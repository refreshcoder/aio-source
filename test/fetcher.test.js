import test from 'node:test';
import assert from 'node:assert/strict';
import { startUpstream } from './helpers.js';
import { fetchText, fetchWithMirrors } from '../src/lib/fetcher.js';

test('fetches a document and supports conditional GET', async (t) => {
  const upstream = await startUpstream({
    '/a.json': { body: { hello: 'world' }, headers: { etag: '"v1"' } },
  });
  t.after(() => upstream.close());

  const first = await fetchText(`${upstream.url}/a.json`);
  assert.equal(first.status, 200);
  assert.deepEqual(JSON.parse(first.text), { hello: 'world' });
  assert.equal(first.etag, '"v1"');

  const second = await fetchText(`${upstream.url}/a.json`, { etag: '"v1"', etagUrl: `${upstream.url}/a.json` });
  assert.equal(second.notModified, true);
  assert.equal(second.status, 304);
});

test('retries retryable server errors', async (t) => {
  let calls = 0;
  const upstream = await startUpstream({
    '/flaky.json': (req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('boom');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
  });
  t.after(() => upstream.close());

  const result = await fetchText(`${upstream.url}/flaky.json`, { retries: 1 });
  assert.equal(result.status, 200);
  assert.equal(calls, 2);
});

test('does not retry non-retryable 404', async (t) => {
  let calls = 0;
  const upstream = await startUpstream({
    '/missing.json': (req, res) => {
      calls += 1;
      res.writeHead(404);
      res.end('nope');
    },
  });
  t.after(() => upstream.close());

  await assert.rejects(() => fetchText(`${upstream.url}/missing.json`, { retries: 3 }), /HTTP 404/);
  assert.equal(calls, 1);
});

test('enforces timeout', async (t) => {
  const upstream = await startUpstream({
    '/slow.json': (req, res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.end('{}');
      }, 400);
    },
  });
  t.after(() => upstream.close());

  await assert.rejects(() => fetchText(`${upstream.url}/slow.json`, { timeoutMs: 60, retries: 0 }), /超时|取消/);
});

test('enforces max response size', async (t) => {
  const upstream = await startUpstream({
    '/big.json': { body: 'x'.repeat(4096) },
  });
  t.after(() => upstream.close());

  await assert.rejects(() => fetchText(`${upstream.url}/big.json`, { maxBytes: 512 }), /响应过大/);
});

test('tries mirrors in order and reports failed attempts', async (t) => {
  const bad = await startUpstream({ '/a.json': { status: 503, body: 'no' } });
  const good = await startUpstream({ '/a.json': { body: { ok: 1 } } });
  t.after(() => bad.close());
  t.after(() => good.close());

  const result = await fetchWithMirrors([`${bad.url}/a.json`, `${good.url}/a.json`], { retries: 0 });
  assert.deepEqual(JSON.parse(result.text), { ok: 1 });
  assert.equal(result.attempts.length, 1);

  await assert.rejects(
    () => fetchWithMirrors([`${bad.url}/a.json`], { retries: 0 }),
    /所有镜像均失败/,
  );
});

test('rejects non-http protocols', async () => {
  await assert.rejects(() => fetchText('file:///etc/passwd'), /仅允许 http\/https/);
  await assert.rejects(() => fetchText('not a url'), /仅允许 http\/https/);
});

test('decodes GBK content when declared', async (t) => {
  const upstream = await startUpstream({
    '/gbk.json': (req, res) => {
      const body = Buffer.from([0x7b, 0x22, 0x6e, 0x22, 0x3a, 0x22, 0xd6, 0xd0, 0x22, 0x7d]); // {"n":"中"}
      res.writeHead(200, { 'content-type': 'application/json; charset=gbk' });
      res.end(body);
    },
  });
  t.after(() => upstream.close());

  const result = await fetchText(`${upstream.url}/gbk.json`);
  assert.deepEqual(JSON.parse(result.text), { n: '中' });
});

test('blocks redirects to private hosts when requested', async (t) => {
  const upstream = await startUpstream({
    '/redirect.json': (req, res) => {
      res.writeHead(302, { location: '/secret.json' });
      res.end();
    },
    '/secret.json': { body: { secret: true } },
  });
  t.after(() => upstream.close());

  await assert.rejects(
    () => fetchText(`${upstream.url}/redirect.json`, { blockPrivateHosts: true }),
    /内网|保留地址/,
  );

  const allowed = await fetchText(`${upstream.url}/redirect.json`);
  assert.deepEqual(JSON.parse(allowed.text), { secret: true });
});

test('blocks IPv4-mapped IPv6 loopback literals', async () => {
  await assert.rejects(
    () => fetchText('http://[::ffff:7f00:1]/x', { blockPrivateHosts: true, timeoutMs: 500 }),
    /内网|保留地址/,
  );
});

test('enforces the size limit while streaming a chunked body', async (t) => {
  const upstream = await startUpstream({
    '/chunked.json': (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('x'.repeat(400));
      res.write('x'.repeat(400));
      res.end();
    },
  });
  t.after(() => upstream.close());

  await assert.rejects(
    () => fetchText(`${upstream.url}/chunked.json`, { maxBytes: 512, retries: 0 }),
    /响应过大/,
  );
});
