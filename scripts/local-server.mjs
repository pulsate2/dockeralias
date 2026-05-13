import http from 'node:http';
import worker from '../src/index.ts';

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';

class LocalKV {
  constructor() { this.store = new Map(); }
  async get(key) { return this.store.get(key) ?? null; }
  async put(key, value) { this.store.set(key, String(value)); }
  async delete(key) { this.store.delete(key); }
  async list(options = {}) {
    const prefix = options.prefix || '';
    const keys = [...this.store.keys()].filter((name) => name.startsWith(prefix)).sort().map((name) => ({ name }));
    return { keys, list_complete: true, cursor: undefined };
  }
}

const env = {
  CONFIG_BACKEND: process.env.CONFIG_BACKEND || 'kv',
  DEFAULT_REGISTRY: process.env.DEFAULT_REGISTRY || 'docker.io',
  ALIASES: process.env.ALIASES || '{}',
  BLOB_PROXY_FALLBACK: process.env.BLOB_PROXY_FALLBACK || 'error',
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || 'dev-token',
  ALIASES_KV: new LocalKV(),
};

const server = http.createServer(async (req, res) => {
  try {
    const url = `http://${req.headers.host || `${HOST}:${PORT}`}${req.url || '/'}`;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const request = new Request(url, {
      method: req.method,
      headers: req.headers,
      body: ['GET', 'HEAD'].includes(req.method || 'GET') ? undefined : body,
    });

    const response = await worker.fetch(request, env);
    res.statusCode = response.status;
    res.statusMessage = response.statusText;
    response.headers.forEach((value, key) => res.setHeader(key, value));
    if (req.method === 'HEAD' || !response.body) return res.end();
    const buffer = Buffer.from(await response.arrayBuffer());
    res.end(buffer);
  } catch (error) {
    console.error(error);
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'local_server_error', message: String(error) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`dockeralias local test server listening at http://${HOST}:${PORT}`);
  console.log(`admin token: ${env.ADMIN_TOKEN}`);
  console.log(`backend: ${env.CONFIG_BACKEND}`);
});
