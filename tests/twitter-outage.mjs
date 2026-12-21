import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const gone = () => Response.json({ code: 'service_discontinued' }, { status: 410 });
const build = { method: 'POST', headers: { 'x-nwnw-action': 'build' } };

async function app(t, upstream) {
  const dir = mkdtempSync(join(tmpdir(), 'nwnw-outage-'));
  const localFetch = globalThis.fetch;
  const listen = Server.prototype.listen;
  let server;
  t.after(() => {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  t.mock.method(Server.prototype, 'listen', function () {
    server = this;
    return listen.call(this, 0, '127.0.0.1');
  });
  const mock = t.mock.method(globalThis, 'fetch', upstream);
  process.env.NWNW_DATA_DIR = dir;
  process.env.NWNW_DISABLE_RESEARCH = '0';
  process.env.TWITTERAPI_KEY = process.env.GLM_API_KEY = 'test-only';
  await import('../server.mjs?test=' + encodeURIComponent(t.name));
  if (!server.listening) await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    request: async (path, opts) => (await localFetch(origin + path, opts)).json(),
    calls: () => mock.mock.callCount(),
    cached: () => readdirSync(join(dir, 'cache')),
  };
}

test('a provider shutdown is distinct from a missing account or exhausted credits', async t => {
  const replies = [
    Response.json({}, { status: 404 }),
    Response.json({}, { status: 402 }),
    gone(),
  ];
  const { request, calls } = await app(t, () => replies.shift());
  const path = '/api/lookup?handle=example';
  assert.equal((await request(path)).error, 'not_found');
  assert.equal((await request(path)).error, 'no_credits');
  assert.equal((await request(path)).error, 'service_discontinued');
  assert.equal((await request('/api/lookup?handle=another')).error, 'service_discontinued');
  assert.equal(calls(), 3);
});

test('shutdown on the second page discards the partial sample and stops new builds', async t => {
  const { request, calls, cached } = await app(t, url => {
    if (url.pathname === '/twitter/user/info') return Response.json({ data: { followers: 2 } });
    if (url.searchParams.get('cursor') === 'next') return gone();
    return Response.json({ followers: [{ userName: 'first' }], has_next_page: true, next_cursor: 'next' });
  });
  assert.equal((await request('/api/lookup?handle=example')).error, 'service_discontinued');
  assert.deepEqual(cached(), []);
  const blocked = await request('/api/board_request?handle=example', build);
  assert.equal(blocked.status, 'offline');
  assert.equal(blocked.reason, 'service_discontinued');
  assert.equal((await request('/api/board_request?handle=swyx', build)).status, 'ready');
  assert.equal(calls(), 3);
});

test('a shutdown during the relationship sweep stops the queue but keeps the lookup cache', async t => {
  const { request, calls } = await app(t, url => {
    if (url.pathname === '/twitter/user/info') return Response.json({ data: { followers: 0 } });
    if (url.pathname === '/twitter/user/followers') return Response.json({ followers: [] });
    return gone();
  });
  const path = '/api/lookup?handle=example';
  const sample = await request(path);
  assert.equal(sample.ok, true);
  await request('/api/board_request?handle=example', build);
  let status;
  for (let i = 0; i < 50; i++) {
    status = await request('/api/board_status?handle=example');
    if (status.status === 'failed') break;
  }
  assert.equal(status.reason, 'service_discontinued');
  assert.deepEqual(await request(path), sample);
  assert.ok(calls() > 2 && calls() <= 2 + 6); // profile, followers and at most one wave of workers
});
