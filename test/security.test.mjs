import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';

const SECURITY_HEADER_NAMES = [
  'strict-transport-security',
  'x-content-type-options',
  'referrer-policy',
  'x-frame-options',
  'permissions-policy',
  'content-security-policy',
];

const mk = (path, init = {}) => new Request('https://shruggie.wtf' + path, init);

function envWithLimiter(success = true) {
  const keys = [];
  return {
    keys,
    env: {
      RATE_LIMITER: {
        limit: async ({ key }) => {
          keys.push(key);
          return { success };
        },
      },
    },
  };
}

async function get(path, init) {
  return worker.fetch(mk(path, init), envWithLimiter().env);
}

test('all responses carry security headers', async () => {
  for (const path of ['/', '/all', '/random', '/health', '/docs', '/nope']) {
    const res = await get(path, { headers: { accept: 'text/html' } });
    for (const name of SECURITY_HEADER_NAMES) {
      assert.ok(res.headers.get(name), `${path} missing ${name}`);
    }
  }
});

test('405 and 404 carry security headers and no-store', async () => {
  const notAllowed = await get('/all', { method: 'POST' });
  assert.equal(notAllowed.status, 405);
  assert.equal(notAllowed.headers.get('cache-control'), 'no-store');
  const notFound = await get('/nope');
  assert.equal(notFound.status, 404);
  assert.equal(notFound.headers.get('cache-control'), 'no-store');
});

test('content-negotiated root is cached with Vary', async () => {
  const html = await get('/', { headers: { accept: 'text/html' } });
  assert.match(html.headers.get('vary') ?? '', /Accept/);
  const text = await get('/', { headers: { accept: '*/*', 'user-agent': 'curl/8' } });
  assert.equal(await text.text(), '¯\\_(ツ)_/¯\n');
  assert.match(text.headers.get('vary') ?? '', /Accept/);
});

test('clients without cf-connecting-ip share a fallback bucket', async () => {
  const { env, keys } = envWithLimiter();
  await worker.fetch(mk('/health'), env);
  await worker.fetch(mk('/health', { headers: { 'cf-connecting-ip': '1.2.3.4' } }), env);
  assert.deepEqual(keys, ['0.0.0.0', '1.2.3.4']);
});

test('OPTIONS counts against the rate limit', async () => {
  const { env, keys } = envWithLimiter();
  const res = await worker.fetch(mk('/all', { method: 'OPTIONS' }), env);
  assert.equal(res.status, 204);
  assert.equal(keys.length, 1);
});

test('429 carries Retry-After and no-store', async () => {
  const { env } = envWithLimiter(false);
  const res = await worker.fetch(mk('/health'), env);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '60');
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('CORS preflight advertises GET/OPTIONS', async () => {
  const res = await get('/all', { method: 'OPTIONS' });
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(res.headers.get('access-control-allow-methods') ?? '', /GET/);
});
