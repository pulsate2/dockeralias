export interface Env {
  ALIASES?: string;
  DEFAULT_REGISTRY?: string;
  ADMIN_TOKEN?: string;
  CONFIG_BACKEND?: "auto" | "d1" | "kv" | "vars";
  BLOB_PROXY_FALLBACK?: "error" | "stream";
  ALIASES_KV?: KVNamespace;
  ALIASES_DB?: D1Database;
}

type AliasMap = Record<string, string>;
type BackendName = "d1" | "kv" | "vars";

type ResolvedImage = {
  registry: string;
  repository: string;
};

type BearerChallenge = {
  realm: string;
  service?: string;
  scope?: string;
};

const DOCKER_HUB_REGISTRY = "registry-1.docker.io";
const KV_ALIAS_PREFIX = "alias:";
const ADMIN_API_PREFIX = "/admin/api/aliases/";
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0, s-maxage=0",
  "CDN-Cache-Control": "no-store",
  "Cloudflare-CDN-Cache-Control": "no-store",
  "Pragma": "no-cache",
  "Expires": "0",
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      console.error(error);
      return json({ error: "internal_error", message: String(error) }, 500);
    }
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/" || url.pathname === "/healthz") {
    return json({ ok: true });
  }

  if (url.pathname === "/admin" || url.pathname === "/admin/") {
    return html(adminHtml());
  }

  if (url.pathname.startsWith("/admin/api/")) {
    return handleAdminApi(request, env, url);
  }

  if (url.pathname === "/v2/" || url.pathname === "/v2") {
    return registryOk();
  }

  const route = parseRegistryRoute(url.pathname);
  if (!route) {
    return registryError("NAME_UNKNOWN", "unknown registry route", 404);
  }

  if (!["GET", "HEAD"].includes(request.method)) {
    return registryError("UNSUPPORTED", "only read-only registry operations are supported", 405);
  }

  const aliases = await readAliases(env);
  const resolved = resolveAlias(route.name, aliases, env.DEFAULT_REGISTRY || "docker.io");
  const upstreamPath = route.kind === "tags/list"
    ? `/v2/${resolved.repository}/tags/list`
    : `/v2/${resolved.repository}/${route.kind}/${route.reference}`;
  const upstreamUrl = new URL(`https://${toRegistryHost(resolved.registry)}${upstreamPath}`);
  upstreamUrl.search = url.search;

  if (route.kind === "blobs") {
    return redirectBlob(request, upstreamUrl, resolved, env);
  }

  return proxyMetadata(request, upstreamUrl, resolved);
}

async function handleAdminApi(request: Request, env: Env, url: URL): Promise<Response> {
  const auth = requireAdmin(request, env);
  if (auth) return auth;

  if (url.pathname === "/admin/api/config" && request.method === "GET") {
    const backend = getBackend(env);
    const aliases = await readAliases(env);
    return json({
      backend,
      writable: backend !== "vars",
      aliases,
      defaultRegistry: env.DEFAULT_REGISTRY || "docker.io",
      hasKvBinding: Boolean(env.ALIASES_KV),
      hasD1Binding: Boolean(env.ALIASES_DB),
    });
  }

  if (url.pathname === "/admin/api/aliases" && request.method === "GET") {
    return json({ aliases: await readAliases(env) });
  }

  if (url.pathname === "/admin/api/aliases" && request.method === "PUT") {
    const body = await request.json().catch(() => null) as { aliases?: AliasMap } | null;
    if (!body?.aliases || typeof body.aliases !== "object" || Array.isArray(body.aliases)) {
      return json({ error: "invalid_aliases" }, 400);
    }
    const normalized = normalizeAliasMap(body.aliases);
    await replaceAliases(env, normalized);
    return json({ ok: true, aliases: await readAliases(env) });
  }

  if (url.pathname.startsWith(ADMIN_API_PREFIX)) {
    const alias = decodeURIComponent(url.pathname.slice(ADMIN_API_PREFIX.length));
    if (!isValidAlias(alias)) return json({ error: "invalid_alias" }, 400);

    if (request.method === "PUT") {
      const body = await request.json().catch(() => null) as { target?: string } | null;
      const target = body?.target?.trim() || "";
      if (!isValidTarget(target)) return json({ error: "invalid_target" }, 400);
      await upsertAlias(env, alias, target);
      return json({ ok: true, alias, target, aliases: await readAliases(env) });
    }

    if (request.method === "DELETE") {
      await deleteAlias(env, alias);
      return json({ ok: true, alias, aliases: await readAliases(env) });
    }
  }

  return json({ error: "not_found" }, 404);
}

function requireAdmin(request: Request, env: Env): Response | null {
  if (!env.ADMIN_TOKEN) {
    return json({ error: "admin_token_not_configured", message: "Set ADMIN_TOKEN in wrangler secrets or vars." }, 503);
  }

  const auth = request.headers.get("authorization") || "";
  const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1];
  const token = bearer || request.headers.get("x-admin-token") || new URL(request.url).searchParams.get("token");
  if (token === env.ADMIN_TOKEN) return null;

  return json({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
}

function getBackend(env: Env): BackendName {
  if (env.CONFIG_BACKEND === "d1") return env.ALIASES_DB ? "d1" : "vars";
  if (env.CONFIG_BACKEND === "kv") return env.ALIASES_KV ? "kv" : "vars";
  if (env.CONFIG_BACKEND === "vars") return "vars";
  if (env.ALIASES_DB) return "d1";
  if (env.ALIASES_KV) return "kv";
  return "vars";
}

async function readAliases(env: Env): Promise<AliasMap> {
  const backend = getBackend(env);
  if (backend === "d1" && env.ALIASES_DB) {
    const result = await env.ALIASES_DB.prepare("SELECT alias, target FROM aliases ORDER BY alias").all<{ alias: string; target: string }>();
    return Object.fromEntries((result.results || []).map((row) => [row.alias, row.target]));
  }
  if (backend === "kv" && env.ALIASES_KV) {
    const aliases: AliasMap = {};
    let cursor: string | undefined;
    do {
      const listed = await env.ALIASES_KV.list({ prefix: KV_ALIAS_PREFIX, cursor });
      await Promise.all(listed.keys.map(async (key) => {
        const target = await env.ALIASES_KV!.get(key.name);
        if (target) aliases[key.name.slice(KV_ALIAS_PREFIX.length)] = target;
      }));
      cursor = listed.list_complete ? undefined : listed.cursor;
    } while (cursor);
    return aliases;
  }
  return parseAliases(env.ALIASES);
}

async function replaceAliases(env: Env, aliases: AliasMap): Promise<void> {
  const backend = getBackend(env);
  if (backend === "vars") throw new Error("configured backend is read-only vars; bind D1 or KV to edit aliases");

  if (backend === "d1" && env.ALIASES_DB) {
    const existing = await readAliases(env);
    const statements: D1PreparedStatement[] = Object.keys(existing).map((alias) =>
      env.ALIASES_DB!.prepare("DELETE FROM aliases WHERE alias = ?").bind(alias),
    );
    for (const [alias, target] of Object.entries(aliases)) {
      statements.push(env.ALIASES_DB.prepare(
        "INSERT INTO aliases(alias, target, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(alias) DO UPDATE SET target = excluded.target, updated_at = CURRENT_TIMESTAMP",
      ).bind(alias, target));
    }
    if (statements.length) await env.ALIASES_DB.batch(statements);
    return;
  }

  if (backend === "kv" && env.ALIASES_KV) {
    const existing = await readAliases(env);
    await Promise.all(Object.keys(existing).map((alias) => env.ALIASES_KV!.delete(`${KV_ALIAS_PREFIX}${alias}`)));
    await Promise.all(Object.entries(aliases).map(([alias, target]) => env.ALIASES_KV!.put(`${KV_ALIAS_PREFIX}${alias}`, target)));
    return;
  }
}

async function upsertAlias(env: Env, alias: string, target: string): Promise<void> {
  const backend = getBackend(env);
  if (backend === "vars") throw new Error("configured backend is read-only vars; bind D1 or KV to edit aliases");
  if (backend === "d1" && env.ALIASES_DB) {
    await env.ALIASES_DB.prepare(
      "INSERT INTO aliases(alias, target, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(alias) DO UPDATE SET target = excluded.target, updated_at = CURRENT_TIMESTAMP",
    ).bind(alias, target).run();
    return;
  }
  if (backend === "kv" && env.ALIASES_KV) {
    await env.ALIASES_KV.put(`${KV_ALIAS_PREFIX}${alias}`, target);
  }
}

async function deleteAlias(env: Env, alias: string): Promise<void> {
  const backend = getBackend(env);
  if (backend === "vars") throw new Error("configured backend is read-only vars; bind D1 or KV to edit aliases");
  if (backend === "d1" && env.ALIASES_DB) {
    await env.ALIASES_DB.prepare("DELETE FROM aliases WHERE alias = ?").bind(alias).run();
    return;
  }
  if (backend === "kv" && env.ALIASES_KV) {
    await env.ALIASES_KV.delete(`${KV_ALIAS_PREFIX}${alias}`);
  }
}

function normalizeAliasMap(input: AliasMap): AliasMap {
  const output: AliasMap = {};
  for (const [alias, target] of Object.entries(input)) {
    const a = alias.trim();
    const t = String(target).trim();
    if (!isValidAlias(a) || !isValidTarget(t)) throw new Error(`invalid alias mapping: ${alias}`);
    output[a] = t;
  }
  return output;
}

function isValidAlias(alias: string): boolean {
  return /^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/i.test(alias) && !alias.startsWith("/") && !alias.endsWith("/");
}

function isValidTarget(target: string): boolean {
  return /^[a-z0-9]+(?:[._:/-][a-z0-9]+)*$/i.test(target) && !target.includes("@") && !target.includes(" ");
}

function parseRegistryRoute(pathname: string): null | { name: string; kind: "manifests" | "blobs" | "tags/list"; reference: string } {
  const match = pathname.match(/^\/v2\/(.+)\/(manifests|blobs|tags\/list)(?:\/(.+))?$/);
  if (!match) return null;

  const [, name, kind, reference = ""] = match;
  if ((kind === "manifests" || kind === "blobs") && !reference) return null;

  return {
    name,
    kind: kind as "manifests" | "blobs" | "tags/list",
    reference,
  };
}

function parseAliases(raw?: string): AliasMap {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return normalizeAliasMap(parsed as AliasMap);
  } catch {
    return {};
  }
}

function resolveAlias(inputName: string, aliases: AliasMap, defaultRegistry: string): ResolvedImage {
  const aliasKeys = Object.keys(aliases).sort((a, b) => b.length - a.length);
  for (const alias of aliasKeys) {
    if (inputName === alias || inputName.startsWith(`${alias}/`)) {
      const suffix = inputName.slice(alias.length).replace(/^\//, "");
      const target = suffix ? `${aliases[alias]}/${suffix}` : aliases[alias];
      return parseTarget(target, defaultRegistry);
    }
  }
  return parseTarget(inputName, defaultRegistry);
}

function parseTarget(target: string, defaultRegistry: string): ResolvedImage {
  const parts = target.split("/").filter(Boolean);
  const first = parts[0] || "";
  const hasRegistry = first.includes(".") || first.includes(":") || first === "localhost" || first === "docker.io";
  const registry = hasRegistry ? first : defaultRegistry;
  const repoParts = hasRegistry ? parts.slice(1) : parts;

  if (registry === "docker.io" && repoParts.length === 1) {
    repoParts.unshift("library");
  }

  if (repoParts.length === 0) {
    throw new Error(`invalid image target: ${target}`);
  }

  return { registry, repository: repoParts.join("/") };
}

function toRegistryHost(registry: string): string {
  return registry === "docker.io" ? DOCKER_HUB_REGISTRY : registry;
}

async function proxyMetadata(request: Request, upstreamUrl: URL, image: ResolvedImage): Promise<Response> {
  const upstreamRequest = buildUpstreamRequest(request, upstreamUrl);
  let response = await fetch(upstreamRequest);

  if (response.status === 401) {
    const token = await getBearerToken(response.headers.get("www-authenticate"), image.repository);
    if (token) response = await fetch(buildUpstreamRequest(request, upstreamUrl, token));
  }

  return copyResponse(response);
}

async function redirectBlob(request: Request, upstreamUrl: URL, image: ResolvedImage, env: Env): Promise<Response> {
  const upstreamRequest = buildUpstreamRequest(request, upstreamUrl, undefined, "manual");
  let response = await fetch(upstreamRequest);

  if (response.status === 401) {
    const token = await getBearerToken(response.headers.get("www-authenticate"), image.repository);
    if (token) response = await fetch(buildUpstreamRequest(request, upstreamUrl, token, "manual"));
  }

  const location = response.headers.get("location");
  if (location && response.status >= 300 && response.status < 400) {
    const headers = new Headers();
    headers.set("Location", location);
    headers.set("Docker-Distribution-API-Version", "registry/2.0");
    // Do not copy content-length/content-type from the registry 3xx response:
    // those describe the redirect HTML body, not the image layer.
    copySelectedHeaders(response.headers, headers, ["docker-content-digest", "range", "accept-ranges"]);
    setNoStore(headers);
    return new Response(null, { status: 307, headers });
  }

  // Safety first: never stream layers through Workers by default. Large blob
  // transfer can burn Cloudflare bandwidth and may violate platform limits. Only
  // enable the explicit debug fallback when you fully understand the traffic cost.
  if (env.BLOB_PROXY_FALLBACK === "stream") {
    return copyResponse(response);
  }

  response.body?.cancel().catch(() => undefined);
  return registryError(
    "BLOB_REDIRECT_UNAVAILABLE",
    "upstream registry did not provide a blob redirect; refusing to proxy layer bytes through Worker",
    502,
  );
}

function buildUpstreamRequest(
  source: Request,
  url: URL,
  bearerToken?: string,
  redirect: RequestRedirect = "follow",
): Request {
  const headers = new Headers();
  copySelectedHeaders(source.headers, headers, [
    "accept",
    "accept-encoding",
    "cache-control",
    "if-none-match",
    "if-modified-since",
    "range",
    "user-agent",
  ]);

  if (bearerToken) headers.set("Authorization", `Bearer ${bearerToken}`);

  return new Request(url.toString(), { method: source.method, headers, redirect });
}

async function getBearerToken(wwwAuthenticate: string | null, repository: string): Promise<string | null> {
  const challenge = parseBearerChallenge(wwwAuthenticate);
  if (!challenge) return null;

  const tokenUrl = new URL(challenge.realm);
  if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
  tokenUrl.searchParams.set("scope", challenge.scope || `repository:${repository}:pull`);

  const response = await fetch(tokenUrl.toString());
  if (!response.ok) return null;

  const data = (await response.json()) as { token?: string; access_token?: string };
  return data.token || data.access_token || null;
}

function parseBearerChallenge(header: string | null): BearerChallenge | null {
  if (!header?.toLowerCase().startsWith("bearer ")) return null;

  const value = header.slice(7);
  const attrs: Record<string, string> = {};
  const pattern = /([a-zA-Z][a-zA-Z0-9_-]*)=(?:"([^"]*)"|([^,]*))(?:,|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    attrs[match[1]] = match[2] ?? match[3] ?? "";
  }

  if (!attrs.realm) return null;
  return { realm: attrs.realm, service: attrs.service, scope: attrs.scope };
}

function copyResponse(response: Response): Response {
  const headers = new Headers();
  response.headers.forEach((value, key) => {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) headers.set(key, value);
  });
  headers.set("Docker-Distribution-API-Version", "registry/2.0");
  setNoStore(headers);
  const location = response.headers.get("location");
  if (location) headers.set("Location", location);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function copySelectedHeaders(source: Headers, target: Headers, names: string[]): void {
  for (const name of names) {
    const value = source.get(name);
    if (value) target.set(name, value);
  }
}

function registryOk(): Response {
  return new Response(null, {
    status: 200,
    headers: {
      "Docker-Distribution-API-Version": "registry/2.0",
      ...NO_STORE_HEADERS,
    },
  });
}

function registryError(code: string, message: string, status: number): Response {
  return json({ errors: [{ code, message }] }, status, { "Docker-Distribution-API-Version": "registry/2.0" });
}

function json(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...NO_STORE_HEADERS, ...extraHeaders },
  });
}

function html(body: string): Response {
  return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", ...NO_STORE_HEADERS } });
}

function setNoStore(headers: Headers): void {
  for (const [key, value] of Object.entries(NO_STORE_HEADERS)) {
    headers.set(key, value);
  }
}

function adminHtml(): string {
  return String.raw`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <title>dockeralias 控制台</title>
  <style>
    :root{color-scheme:dark;--bg:#07111f;--card:rgba(15,23,42,.86);--card2:rgba(2,6,23,.56);--line:rgba(148,163,184,.18);--line2:rgba(148,163,184,.32);--text:#e5edf8;--muted:#94a3b8;--blue:#38bdf8;--indigo:#6366f1;--green:#22c55e;--red:#ef4444;--amber:#f59e0b;--shadow:0 22px 70px rgba(0,0,0,.42);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
    *{box-sizing:border-box}html{scroll-behavior:smooth;width:100%;overflow-x:hidden}body{margin:0;width:100%;min-width:0;min-height:100vh;overflow-x:hidden;color:var(--text);background:radial-gradient(circle at 10% 8%,rgba(56,189,248,.25),transparent 26%),radial-gradient(circle at 88% 0,rgba(99,102,241,.24),transparent 28%),linear-gradient(135deg,#020617 0%,var(--bg) 55%,#111827 100%)}
    body:before{content:"";position:fixed;inset:0;pointer-events:none;background-image:linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);background-size:42px 42px;mask-image:linear-gradient(to bottom,#000,transparent 82%)}
    button,input,textarea{font:inherit;max-width:100%}button{border:0;border-radius:14px;padding:11px 15px;color:#fff;background:linear-gradient(135deg,#2563eb,#4f46e5);font-weight:800;cursor:pointer;box-shadow:0 12px 28px rgba(37,99,235,.22);touch-action:manipulation}button.secondary{background:rgba(30,41,59,.88);border:1px solid var(--line2);box-shadow:none;color:#dbeafe}button.ghost{background:transparent;border:1px solid var(--line);box-shadow:none;color:#cbd5e1}button.danger{background:linear-gradient(135deg,#dc2626,#f97316)}button:disabled{opacity:.55;cursor:not-allowed}button:hover{filter:brightness(1.08)}
    input,textarea{width:100%;border:1px solid var(--line2);border-radius:15px;background:rgba(2,6,23,.72);color:var(--text);padding:12px 13px;outline:none}textarea{min-height:190px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;line-height:1.55}input:focus,textarea:focus{border-color:rgba(56,189,248,.85);box-shadow:0 0 0 4px rgba(56,189,248,.13)}label{display:block;margin:0 0 7px;color:#cbd5e1;font-size:12px;font-weight:800}.muted{color:var(--muted)}.code,code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;border:1px solid var(--line);background:rgba(2,6,23,.62);border-radius:9px;padding:3px 7px;color:#dbeafe}
    .hidden{display:none!important}.app{position:relative;z-index:1;min-height:100vh}.login{min-height:100vh;display:grid;place-items:center;padding:22px}.login-card{width:min(460px,100%);border:1px solid var(--line);background:linear-gradient(135deg,rgba(15,23,42,.94),rgba(30,41,59,.74));backdrop-filter:blur(18px);box-shadow:var(--shadow);border-radius:30px;padding:28px}.logo{width:56px;height:56px;border-radius:18px;display:grid;place-items:center;background:linear-gradient(135deg,var(--blue),var(--indigo));font-size:28px;box-shadow:0 16px 36px rgba(56,189,248,.22)}.login h1{margin:18px 0 8px;font-size:32px;letter-spacing:-.04em}.login p{margin:0 0 22px;color:var(--muted);line-height:1.65}.login-actions{display:grid;grid-template-columns:1fr auto;gap:10px;margin-top:12px}.login-foot{margin-top:18px;border-top:1px solid var(--line);padding-top:16px;color:var(--muted);font-size:13px;line-height:1.6}
    .layout{display:grid;grid-template-columns:280px minmax(0,1fr);gap:22px;width:min(1440px,100%);max-width:100%;margin:0 auto;padding:24px}.side{position:sticky;top:24px;height:calc(100vh - 48px);border:1px solid var(--line);background:var(--card);backdrop-filter:blur(18px);box-shadow:var(--shadow);border-radius:28px;padding:20px;display:flex;flex-direction:column}.brand{display:flex;align-items:center;gap:12px;padding-bottom:18px;border-bottom:1px solid var(--line)}.brand .logo{width:46px;height:46px;font-size:22px;border-radius:16px}.brand h2{margin:0;font-size:18px}.brand small{color:var(--muted)}.nav{display:grid;gap:8px;margin:20px 0}.nav button{width:100%;text-align:left;background:transparent;border:1px solid transparent;box-shadow:none;color:#cbd5e1;display:flex;gap:10px;align-items:center}.nav button.active,.nav button:hover{background:rgba(30,41,59,.72);border-color:var(--line)}.side-foot{margin-top:auto;color:var(--muted);font-size:12px;line-height:1.65}.topbar{display:none}.main{min-width:0;width:100%;display:block}.hero,.card{border:1px solid var(--line);background:var(--card);backdrop-filter:blur(18px);box-shadow:var(--shadow);border-radius:24px}.hero{padding:24px;background:linear-gradient(135deg,rgba(15,23,42,.95),rgba(30,41,59,.72)),radial-gradient(circle at 90% 8%,rgba(56,189,248,.28),transparent 24%)}.hero h1{margin:10px 0 8px;font-size:clamp(26px,4vw,42px);letter-spacing:-.045em;line-height:1.05;overflow-wrap:anywhere}.hero p{margin:0;color:var(--muted);line-height:1.7}.badge{display:inline-flex;gap:8px;align-items:center;border:1px solid rgba(56,189,248,.28);background:rgba(14,165,233,.12);color:#bae6fd;border-radius:999px;padding:6px 10px;font-size:12px;font-weight:900;text-transform:uppercase;letter-spacing:.08em}.dot{width:8px;height:8px;border-radius:99px;background:var(--muted)}.dot.ok{background:var(--green);box-shadow:0 0 0 4px rgba(34,197,94,.12)}.dot.warn{background:var(--amber);box-shadow:0 0 0 4px rgba(245,158,11,.12)}.card{padding:18px}.head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;margin-bottom:16px}.head h2{margin:0;font-size:19px}.head p{margin:5px 0 0;color:var(--muted);font-size:13px;line-height:1.55}.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;min-width:0}.top-stats{margin:0 0 12px}.stat{border:1px solid var(--line);border-radius:12px;background:rgba(2,6,23,.44);padding:8px 10px;display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:8px;min-width:0}.stat span{display:block;color:var(--muted);font-size:12px;white-space:nowrap}.stat b{display:block;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right}.form2{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.35fr) auto;gap:12px;align-items:end}.toolbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.search{max-width:360px}.templates{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.tpl{border:1px solid var(--line);background:var(--card2);border-radius:18px;padding:14px;display:grid;gap:10px}.tpl b{font-size:16px}.tpl small{color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.table-wrap{overflow:auto;border:1px solid var(--line);border-radius:18px;background:rgba(2,6,23,.25)}table{width:100%;border-collapse:collapse;min-width:860px}th,td{padding:13px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:middle}th{color:#93c5fd;background:rgba(15,23,42,.72);font-size:12px;text-transform:uppercase;letter-spacing:.05em}tr:last-child td{border-bottom:0}tr:hover td{background:rgba(30,41,59,.34)}.pull{color:#a7f3d0;max-width:390px;display:inline-block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:middle}.alias-card code{display:block;max-width:100%;overflow-x:auto;white-space:nowrap;-webkit-overflow-scrolling:touch}.actions{display:flex;justify-content:flex-end;gap:8px}.empty{text-align:center;color:var(--muted);padding:42px 18px}.cards-list{display:none}.alias-card{border:1px solid var(--line);background:var(--card2);border-radius:18px;padding:14px;display:grid;gap:10px}.alias-card .pair{display:grid;gap:4px}.alias-card .pair span{color:var(--muted);font-size:12px}.alias-card .actions{justify-content:flex-start;flex-wrap:wrap}.status{white-space:pre-wrap;border:1px solid var(--line);background:var(--card2);border-radius:16px;padding:13px 14px;color:#cbd5e1;line-height:1.55;min-height:50px}.toast{position:fixed;right:22px;bottom:22px;z-index:1000;max-width:min(420px,calc(100vw - 28px));border:1px solid var(--line);background:rgba(15,23,42,.96);backdrop-filter:blur(18px);box-shadow:var(--shadow);border-radius:16px;padding:13px 15px;color:#dbeafe;line-height:1.5;transform:translateY(16px);opacity:0;pointer-events:none;transition:opacity .18s ease,transform .18s ease}.toast.show{opacity:1;transform:translateY(0)}.toast.ok{border-color:rgba(34,197,94,.46);color:#bbf7d0}.toast.error{border-color:rgba(239,68,68,.65);color:#fecaca}.section{display:none}.section.active{display:block}.section.active>.card,.section.active>.stats{margin-top:12px}.section.active>.card:first-child,.section.active>.stats:first-child{margin-top:0}.bottom-nav{display:none}.desktop-hint{display:block}.mobile-hide{display:initial}
    @media(max-width:1080px){.layout{display:block;width:100%;max-width:100%;padding:14px 14px calc(96px + env(safe-area-inset-bottom))}.side{display:none}.topbar{position:sticky;top:0;z-index:5;display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:10px 12px;border-bottom:1px solid var(--line);background:rgba(2,6,23,.88);backdrop-filter:blur(16px)}.topbar .brand{border:0;padding:0;min-width:0}.topbar .brand .logo{width:38px;height:38px;flex:0 0 auto}.topbar .brand h2{font-size:16px}.topbar .brand small{display:block;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.topbar button{padding:8px 10px;border-radius:12px;flex:0 0 auto}.main{display:block}.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;overflow:visible;padding-bottom:0}.templates{grid-template-columns:repeat(2,minmax(0,1fr))}.bottom-nav{position:fixed!important;z-index:999;left:10px;right:10px;bottom:calc(10px + env(safe-area-inset-bottom));display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:5px;width:auto;max-width:none;border:1px solid var(--line);background:rgba(2,6,23,.94);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);border-radius:20px;padding:6px;box-shadow:0 18px 50px rgba(0,0,0,.55)}.bottom-nav button{min-width:0;padding:9px 4px;border-radius:14px;background:transparent;border:1px solid transparent;box-shadow:none;font-size:12px;line-height:1;color:#cbd5e1;white-space:nowrap}.bottom-nav button.active{background:rgba(37,99,235,.34);border-color:rgba(96,165,250,.36);color:#fff}.toast{left:10px;right:10px;bottom:calc(76px + env(safe-area-inset-bottom));max-width:none}}
    @media(max-width:720px){.login{padding:12px}.login-card{width:100%;border-radius:22px;padding:20px}.login h1{font-size:28px}.login-actions{grid-template-columns:1fr}.layout{padding:10px 10px calc(92px + env(safe-area-inset-bottom))}.hero{display:none}.card{border-radius:18px;padding:14px}.mobile-hide{display:none!important}.hero h1{font-size:26px;line-height:1.12}.hero p{font-size:14px}.desktop-hint{display:none}.head{display:grid;gap:10px;margin-bottom:12px}.head h2{font-size:18px}.head p{font-size:12px}.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;overflow:visible;padding-bottom:0}.stat{padding:7px 5px;border-radius:12px;min-width:0;text-align:center;display:grid;grid-template-columns:1fr;gap:3px}.stat span{font-size:10px;line-height:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.stat b{font-size:12px;line-height:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:center}.form2{grid-template-columns:1fr;gap:10px}.templates{grid-template-columns:1fr;gap:10px}.search{max-width:none}.table-wrap{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}.cards-list{display:none}.toolbar{align-items:stretch;gap:8px}.toolbar>*,.toolbar input,.toolbar button{width:100%}.alias-card{border-radius:16px;padding:12px}.alias-card .actions{display:grid;grid-template-columns:1fr 1fr 1fr;gap:7px}.alias-card .actions button{padding:9px 6px;font-size:12px}.bottom-nav{left:8px;right:8px;bottom:calc(8px + env(safe-area-inset-bottom));border-radius:18px}.bottom-nav button{font-size:11px;padding:9px 2px}table{min-width:680px}th,td{padding:10px 8px}.actions{gap:6px}.actions button{padding:8px 8px;font-size:12px}.pull{max-width:220px}}
    @media(max-width:380px){.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:5px;overflow:visible}.stat{padding:7px 3px}.stat span{font-size:9px}.stat b{font-size:11px}.bottom-nav button{font-size:10px}.topbar .brand small{max-width:110px}.alias-card .actions{grid-template-columns:1fr}.hero h1{font-size:24px}}
  </style>
</head>
<body>
<div class="app">
  <section id="loginView" class="login">
    <div class="login-card">
      <div class="logo">🐳</div>
      <h1>dockeralias</h1>
      <p>登录控制台后管理镜像别名。Manifest 由 Worker 代理，Blob/Layer 默认只走 307 重定向。</p>
      <label for="loginToken">ADMIN_TOKEN</label>
      <input id="loginToken" type="password" placeholder="输入后台 Token" autocomplete="current-password" />
      <div class="login-actions"><button id="loginBtn">登录</button><button id="toggleLoginToken" class="secondary">显示</button></div>
      <div id="loginStatus" class="login-foot">Token 会保存在当前浏览器 localStorage。生产环境请使用强随机 token。</div>
    </div>
  </section>

  <section id="dashView" class="hidden">
    <div class="topbar"><div class="brand"><div class="logo">🐳</div><div><h2>dockeralias</h2><small id="topBackend">-</small></div></div><button id="logoutTop" class="ghost">退出</button></div>
    <div class="layout">
      <aside class="side">
        <div class="brand"><div class="logo">🐳</div><div><h2>dockeralias</h2><small>Registry Alias Console</small></div></div>
        <nav class="nav">
          <button data-tab="aliases" class="active">🧭 别名管理</button>
          <button data-tab="add">➕ 添加别名</button>
          <button data-tab="import">📦 导入导出</button>
          <button data-tab="status">🛡️ 系统状态</button>
        </nav>
        <div class="side-foot"><b>Redirect-only</b><br>Layer 不穿过 Worker；上游无 Location 就返回 502，避免 Cloudflare 大流量。</div>
      </aside>
      <main class="main">
        <section class="stats top-stats"><div class="stat"><span>后端</span><b id="backend">-</b></div><div class="stat"><span>别名数量</span><b id="aliasCount">0</b></div><div class="stat"><span>默认 Registry</span><b id="defaultRegistry">-</b></div><div class="stat"><span>Blob 策略</span><b style="color:#86efac">307 only</b></div></section>

        <section id="tab-aliases" class="section active">
          <div class="card"><div class="head"><div><h2>别名列表</h2><p>查看、搜索、编辑、复制 pull 命令。</p></div><div class="toolbar"><input id="filter" class="search" placeholder="搜索 alias / target"><button id="reload" class="secondary">刷新</button></div></div><div class="table-wrap"><table><thead><tr><th>Alias</th><th>Target</th><th>Pull 命令</th><th style="text-align:right">操作</th></tr></thead><tbody id="rows"></tbody></table></div><div id="cardsList" class="cards-list"></div></div>
        </section>

        <section id="tab-add" class="section">
          <div class="card"><div class="head"><div><h2>添加 / 更新别名</h2><p>Alias 支持 <span class="code">自定义/自定义</span> 多层路径；按最长前缀匹配。</p></div></div><div class="form2"><div><label for="alias">Alias</label><input id="alias" placeholder="dockerhub / ghcr / custom/name"></div><div><label for="target">Target</label><input id="target" placeholder="docker.io / ghcr.io / docker.io/library/alpine"></div><button id="upsert">保存</button></div></div>
          <div class="card"><div class="head"><div><h2>快速添加</h2><p>常用 Registry 前缀模板。</p></div></div><div id="templatesBox" class="templates"></div></div>
        </section>

        <section id="tab-import" class="section">
          <div class="card"><div class="head"><div><h2>批量导入 / 导出</h2><p>导入会替换全部别名，请先导出备份。</p></div><div class="toolbar"><button id="exportJson" class="secondary">导出 JSON</button><button id="fillRecommended" class="ghost">推荐配置</button></div></div><textarea id="importText" placeholder='{"dockerhub":"docker.io","ghcr":"ghcr.io"}'></textarea><div class="toolbar" style="margin-top:12px"><button id="importJson">导入并替换</button></div></div>
        </section>

        <section id="tab-status" class="section">
          <div class="card"><div class="head"><div><h2>系统状态</h2><p>后端绑定、可写状态和安全策略。</p></div><button id="logout" class="danger">退出登录</button></div><div class="stats"><div class="stat"><span>KV</span><b id="kv">-</b></div><div class="stat"><span>D1</span><b id="d1">-</b></div><div class="stat"><span>可写</span><b id="writable">-</b></div><div class="stat"><span>安全</span><b style="color:#86efac">拒绝中转</b></div></div></div>
          <div class="card"><div class="head"><div><h2>Blob 策略</h2><p>当前为 redirect-only。上游 registry 不提供 Location 时，Worker 返回 502，不会代理 layer 数据。</p></div></div><div class="status">Cache-Control: no-store<br>Blob fallback: error<br>Docker API: read-only</div></div>
        </section>
      </main>
    </div>
    <nav class="bottom-nav"><button data-tab="aliases" class="active">列表</button><button data-tab="add">添加</button><button data-tab="import">导入</button><button data-tab="status">状态</button></nav>
    <div id="toast" class="toast"></div>
  </section>
</div>
<script>
const $=id=>document.getElementById(id);const recommended={dockerhub:'docker.io',ghcr:'ghcr.io',quay:'quay.io',k8s:'registry.k8s.io'};let aliases={},config={},activeTab='aliases';
$('loginToken').value=localStorage.getItem('dockeralias_token')||'';$('loginBtn').onclick=login;$('toggleLoginToken').onclick=()=>{$('loginToken').type=$('loginToken').type==='password'?'text':'password';$('toggleLoginToken').textContent=$('loginToken').type==='password'?'显示':'隐藏'};$('reload').onclick=load;$('filter').oninput=render;$('upsert').onclick=upsert;$('fillRecommended').onclick=()=>{$('importText').value=JSON.stringify(recommended,null,2)};$('importJson').onclick=importJson;$('exportJson').onclick=exportJson;$('logout').onclick=logout;$('logoutTop').onclick=logout;document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>setTab(b.dataset.tab));
function token(){return localStorage.getItem('dockeralias_token')||''}function originHost(){return location.host||'registry.example.com'}function headers(){return {'Authorization':'Bearer '+token(),'Content-Type':'application/json'}}function showLogin(msg){$('loginView').classList.remove('hidden');$('dashView').classList.add('hidden');if(msg)$('loginStatus').textContent=msg}function showDash(){$('loginView').classList.add('hidden');$('dashView').classList.remove('hidden')}let toastTimer;function setStatus(m,t=''){const el=$('toast');if(!el)return;el.textContent=m;el.className='toast show '+t;clearTimeout(toastTimer);toastTimer=setTimeout(()=>{el.className='toast '+t},3200)}function setLoginStatus(m,t=''){$('loginStatus').textContent=m;$('loginStatus').style.color=t==='error'?'#fecaca':'var(--muted)'}
async function api(path,opt={}){const res=await fetch(path,{...opt,headers:{...headers(),...(opt.headers||{})}});const text=await res.text();let data;try{data=text?JSON.parse(text):{}}catch{data={raw:text}}if(!res.ok)throw new Error(data.message||data.error||res.status+' '+res.statusText);return data}
async function login(){const t=$('loginToken').value.trim();if(!t)return setLoginStatus('请输入 ADMIN_TOKEN。','error');localStorage.setItem('dockeralias_token',t);setLoginStatus('正在验证...');try{await load();showDash()}catch(e){localStorage.removeItem('dockeralias_token');setLoginStatus('登录失败：'+e.message,'error')}}
function logout(){localStorage.removeItem('dockeralias_token');aliases={};render();showLogin('已退出登录。')}async function load(){const data=await api('/admin/api/config');config=data;aliases=data.aliases||{};$('backend').textContent=data.backend||'-';$('topBackend').textContent='backend: '+(data.backend||'-');$('defaultRegistry').textContent=data.defaultRegistry||'-';$('kv').textContent=data.hasKvBinding?'已绑定':'未绑定';$('d1').textContent=data.hasD1Binding?'已绑定':'未绑定';$('writable').textContent=data.writable?'是':'否';setStatus('加载成功：'+Object.keys(aliases).length+' 条别名。','ok');render()}
function setTab(tab){activeTab=tab;document.querySelectorAll('.section').forEach(s=>s.classList.remove('active'));$('tab-'+tab).classList.add('active');document.querySelectorAll('[data-tab]').forEach(b=>b.classList.toggle('active',b.dataset.tab===tab));window.scrollTo({top:0,behavior:'smooth'}) }
function renderTemplates(){$('templatesBox').innerHTML=Object.entries(recommended).map(([a,t])=>'<div class="tpl"><div><b>'+esc(a)+'</b><br><small>'+esc(t)+'</small></div><button class="secondary" onclick="quickAdd(\''+a+'\',\''+t+'\')">添加</button></div>').join('')}
function filtered(){const q=$('filter')?.value.trim().toLowerCase()||'';return Object.entries(aliases).sort(([a],[b])=>a.localeCompare(b)).filter(([a,t])=>!q||a.toLowerCase().includes(q)||String(t).toLowerCase().includes(q))}
function render(){const rows=filtered();$('aliasCount').textContent=Object.keys(aliases).length;const html=rows.map(([a,t])=>{const pull='docker pull '+originHost()+'/'+a+':latest';return '<tr><td><code>'+esc(a)+'</code></td><td><code>'+esc(t)+'</code></td><td><span class="pull">'+esc(pull)+'</span></td><td><div class="actions"><button class="ghost" onclick="copyPull(\''+enc(a)+'\')">复制</button><button class="secondary" onclick="editAlias(\''+enc(a)+'\')">编辑</button><button class="danger" onclick="removeAlias(\''+enc(a)+'\')">删除</button></div></td></tr>'}).join('')||'<tr><td colspan="4"><div class="empty">暂无别名，去“添加”页面创建一个。</div></td></tr>';$('rows').innerHTML=html;$('cardsList').innerHTML=rows.map(([a,t])=>{const pull='docker pull '+originHost()+'/'+a+':latest';return '<div class="alias-card"><div class="pair"><span>Alias</span><code>'+esc(a)+'</code></div><div class="pair"><span>Target</span><code>'+esc(t)+'</code></div><div class="pair"><span>Pull</span><code>'+esc(pull)+'</code></div><div class="actions"><button class="ghost" onclick="copyPull(\''+enc(a)+'\')">复制</button><button class="secondary" onclick="editAlias(\''+enc(a)+'\')">编辑</button><button class="danger" onclick="removeAlias(\''+enc(a)+'\')">删除</button></div></div>'}).join('')||'<div class="empty">暂无别名，去“添加”页面创建一个。</div>'}
function quickAdd(a,t){$('alias').value=a;$('target').value=t;setTab('add')}function editAlias(e){const a=dec(e);$('alias').value=a;$('target').value=aliases[a]||'';setTab('add')}async function upsert(){const a=$('alias').value.trim(),t=$('target').value.trim();if(!a||!t)return setStatus('Alias 和 Target 都不能为空。','error');try{const d=await api('/admin/api/aliases/'+encodeURIComponent(a),{method:'PUT',body:JSON.stringify({target:t})});aliases=d.aliases||aliases;$('alias').value='';$('target').value='';setStatus('已保存：'+a+' → '+t,'ok');render();setTab('aliases')}catch(e){setStatus('保存失败：'+e.message,'error');setTab('status')}}
async function removeAlias(e){const a=dec(e);if(!confirm('确认删除 '+a+' ?'))return;try{const d=await api('/admin/api/aliases/'+encodeURIComponent(a),{method:'DELETE'});aliases=d.aliases||aliases;setStatus('已删除：'+a,'ok');render()}catch(err){setStatus('删除失败：'+err.message,'error');setTab('status')}}async function importJson(){try{const parsed=JSON.parse($('importText').value||'{}');if(!parsed||Array.isArray(parsed)||typeof parsed!=='object')throw new Error('必须是 JSON object');const d=await api('/admin/api/aliases',{method:'PUT',body:JSON.stringify({aliases:parsed})});aliases=d.aliases||{};setStatus('导入成功：'+Object.keys(aliases).length+' 条别名。','ok');render();setTab('aliases')}catch(e){setStatus('导入失败：'+e.message,'error');setTab('status')}}function exportJson(){const blob=new Blob([JSON.stringify(aliases,null,2)],{type:'application/json'});const a=Object.assign(document.createElement('a'),{href:URL.createObjectURL(blob),download:'dockeralias-aliases.json'});a.click();URL.revokeObjectURL(a.href);setStatus('已导出 JSON。','ok')}
async function copyPull(e){const a=dec(e),cmd='docker pull '+originHost()+'/'+a+':latest';try{await navigator.clipboard.writeText(cmd);setStatus('已复制：'+cmd,'ok')}catch{setStatus(cmd,'ok')}}function esc(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}function enc(s){return encodeURIComponent(s)}function dec(s){return decodeURIComponent(s)}
renderTemplates();render();if(token()){load().then(showDash).catch(e=>showLogin('自动登录失败：'+e.message))}else showLogin();
</script>
</body>
</html>`;
}
