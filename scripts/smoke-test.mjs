import assert from 'node:assert/strict';
import worker from '../src/index.ts';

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

class LocalD1Statement {
  constructor(db, sql) { this.db = db; this.sql = sql; this.params = []; }
  bind(...params) { this.params = params; return this; }
  async all() {
    if (/SELECT alias, target FROM aliases/i.test(this.sql)) {
      return { results: [...this.db.rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([alias, target]) => ({ alias, target })) };
    }
    throw new Error('Unsupported LocalD1 all SQL: ' + this.sql);
  }
  async run() {
    if (/DELETE FROM aliases WHERE alias = \?/i.test(this.sql)) {
      this.db.rows.delete(this.params[0]);
      return { success: true };
    }
    if (/INSERT INTO aliases/i.test(this.sql)) {
      this.db.rows.set(this.params[0], this.params[1]);
      return { success: true };
    }
    throw new Error('Unsupported LocalD1 run SQL: ' + this.sql);
  }
}

class LocalD1 {
  constructor() { this.rows = new Map(); }
  prepare(sql) { return new LocalD1Statement(this, sql); }
  async batch(statements) { return Promise.all(statements.map((statement) => statement.run())); }
}

function makeEnv(backend) {
  return {
    CONFIG_BACKEND: backend,
    DEFAULT_REGISTRY: 'docker.io',
    ALIASES: '{}',
    ADMIN_TOKEN: 'dev-token',
    ...(backend === 'kv' ? { ALIASES_KV: new LocalKV() } : {}),
    ...(backend === 'd1' ? { ALIASES_DB: new LocalD1() } : {}),
  };
}

async function call(env, path, init = {}) {
  const req = new Request(`http://local.test${path}`, init);
  return worker.fetch(req, env);
}

async function json(env, path, init = {}) {
  const res = await call(env, path, init);
  const text = await res.text();
  return { res, data: text ? JSON.parse(text) : null };
}

function auth(init = {}) {
  return {
    ...init,
    headers: {
      Authorization: 'Bearer dev-token',
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  };
}

async function testBackend(backend) {
  const env = makeEnv(backend);
  const config0 = await json(env, '/admin/api/config', auth());
  assert.equal(config0.res.status, 200);
  assert.equal(config0.data.backend, backend);
  assert.deepEqual(config0.data.aliases, {});
  assert.equal(config0.data.writable, true);

  const upsert = await json(env, '/admin/api/aliases/alpine', auth({
    method: 'PUT',
    body: JSON.stringify({ target: 'docker.io/library/alpine' }),
  }));
  assert.equal(upsert.res.status, 200);
  assert.equal(upsert.data.aliases.alpine, 'docker.io/library/alpine');

  const upsert2 = await json(env, '/admin/api/aliases/nginx', auth({
    method: 'PUT',
    body: JSON.stringify({ target: 'docker.io/library/nginx' }),
  }));
  assert.equal(upsert2.res.status, 200);
  assert.equal(upsert2.data.aliases.nginx, 'docker.io/library/nginx');

  const replace = await json(env, '/admin/api/aliases', auth({
    method: 'PUT',
    body: JSON.stringify({ aliases: { busybox: 'docker.io/library/busybox' } }),
  }));
  assert.equal(replace.res.status, 200);
  assert.deepEqual(replace.data.aliases, { busybox: 'docker.io/library/busybox' });

  const del = await json(env, '/admin/api/aliases/busybox', auth({ method: 'DELETE' }));
  assert.equal(del.res.status, 200);
  assert.deepEqual(del.data.aliases, {});
}

const env = makeEnv('kv');
const health = await json(env, '/healthz');
assert.equal(health.res.status, 200);
assert.equal(health.data.ok, true);

const v2 = await call(env, '/v2/');
assert.equal(v2.status, 200);
assert.equal(v2.headers.get('Docker-Distribution-API-Version'), 'registry/2.0');

const adminPage = await call(env, '/admin');
assert.equal(adminPage.status, 200);
assert.match(await adminPage.text(), /dockeralias 控制台|Registry Alias Console/);

const unauthorized = await json(env, '/admin/api/config');
assert.equal(unauthorized.res.status, 401);
assert.equal(unauthorized.data.error, 'unauthorized');

const invalid = await json(env, '/admin/api/aliases/bad%20name', auth({
  method: 'PUT',
  body: JSON.stringify({ target: 'docker.io/library/busybox' }),
}));
assert.equal(invalid.res.status, 400);
assert.equal(invalid.data.error, 'invalid_alias');

await testBackend('kv');
await testBackend('d1');

console.log('Smoke tests passed');
console.log(JSON.stringify({
  tested: [
    'GET /healthz',
    'GET /v2/',
    'GET /admin',
    'GET /admin/api/config unauthorized',
    'GET /admin/api/config authorized',
    'KV: PUT/list/replace/DELETE aliases',
    'D1: PUT/list/replace/DELETE aliases',
    'invalid alias validation',
  ],
}, null, 2));
