import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { baseSettings, buildOnce, makeConfig, readJson, startUpstream, tempDir } from './helpers.js';
import { createHubServer, listen } from '../src/lib/server.js';
import { Metrics } from '../src/lib/metrics.js';
import { encodeSelection } from '../src/lib/profiles.js';

test('serves config, status, metrics and protects refresh', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const upstream = await startUpstream({
    '/a.json': { body: { sites: [{ key: 's1', name: '站点1', type: 1, api: 'https://x/1.xml' }, { key: 's2', name: '站点2', type: 1, api: 'https://x/2.xml' }] } },
  });
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings({ publicBaseUrl: '', server: { host: '127.0.0.1', port: 0, adminToken: 'secret', trustProxy: false } }),
    sources: [{ id: 'one', name: '源一', priority: 1, urls: [`${upstream.url}/a.json`] }],
  });
  const { result, aggregator, metrics, logger } = await buildOnce(config);
  assert.equal(result.ok, true);

  const server = createHubServer({ config, aggregator, logger, metrics: metrics || new Metrics() });
  const address = await listen(server, { host: '127.0.0.1', port: 0 });
  const root = `http://127.0.0.1:${address.port}`;
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  );

  const get = async (pathname, options) => {
    const response = await fetch(root + pathname, options);
    return { status: response.status, headers: response.headers, body: await response.text() };
  };

  let response = await get('/');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(response.body, /TVBox Hub/);

  response = await get('/tvbox.json');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).sites.length, 2);
  assert.equal(response.headers.get('content-encoding'), 'gzip');
  const etag = response.headers.get('etag');
  assert.ok(etag);

  response = await get('/tvbox.json', { headers: { 'if-none-match': etag } });
  assert.equal(response.status, 304);

  response = await get('/tvbox.json', { headers: { 'accept-encoding': 'gzip;q=0' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(JSON.parse(response.body).sites.length, 2);

  response = await get('/multi.json');
  assert.equal(response.status, 200);
  const multi = JSON.parse(response.body);
  assert.match(response.headers.get('cache-control'), /private/);
  assert.match(response.headers.get('vary'), /Host/);
  assert.equal(multi.urls[0].url, `${root}/tvbox.json`);
  assert.equal(multi.urls[1].url, `${root}/sources/one.json`);

  response = await get('/sources/one.json');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).sites.length, 2);

  response = await get('/healthz');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).ok, true);

  response = await get('/readyz');
  assert.equal(response.status, 200);

  response = await get('/metrics');
  assert.equal(response.status, 200);
  assert.match(response.body, /tvboxhub_sites 2/);
  assert.match(response.body, /tvboxhub_source_up\{id="one",name="源一"\} 1/);

  response = await get('/status.json');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).ok, true);

  response = await get('/api/status');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).ok, true);
  assert.ok(JSON.parse(response.body).ageSeconds >= 0);

  response = await get('/api/version');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).version, '0.1.0');

  response = await get('/tree');
  assert.equal(response.status, 200);
  assert.match(response.body, /聚合树/);

  response = await get('/api/tree');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).sources.length, 1);

  response = await get('/tree.json');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).mode, 'merged');

  response = await get('/home.json');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body)._meta.scope, 'home');

  response = await get('/api/home');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body)._meta.scope, 'home');

  response = await get('/console');
  assert.equal(response.status, 200);
  assert.match(response.body, /聚合控制台/);

  response = await get('/api/catalog');
  assert.equal(response.status, 200);
  const catalog = JSON.parse(response.body);
  assert.ok(catalog.entries.length >= 2);
  assert.ok(catalog.profiles.length > 0);
  assert.equal(catalog.entries[0].recommended, true);

  const leaf = catalog.entries.find((entry) => entry.selectable);
  const token = encodeSelection({ mode: 'single', ids: [leaf.id] });
  response = await get(`/p/${token}/tvbox.json`);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).urls.length, 1);

  const mergedToken = encodeSelection({ mode: 'merged', ids: [leaf.id] });
  response = await get(`/p/${mergedToken}/tvbox.json`);
  assert.equal(response.status, 200);
  const merged = JSON.parse(response.body);
  assert.equal(merged._meta.mode, 'merged');
  assert.equal(merged.sites.length, 2);
  assert.equal(merged.urls, undefined);

  response = await get(`/p/${mergedToken}/home.json`);
  assert.equal(response.status, 200);
  const home = JSON.parse(response.body);
  assert.equal(home._meta.scope, 'home');
  assert.ok(home.sites.length <= merged.sites.length);

  response = await get('/p/not-a-token/tvbox.json');
  assert.equal(response.status, 400);

  response = await get('/profiles/stable.json');
  assert.equal(response.status, 200);
  assert.ok(JSON.parse(response.body).urls.length >= 1);

  response = await get('/api/probe?source=one');
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).ok, true);

  response = await get('/..%2F..%2Fetc%2Fpasswd');
  assert.equal(response.status, 404);

  response = await get('/api/refresh', { method: 'POST' });
  assert.equal(response.status, 401);

  response = await get('/api/refresh', { method: 'POST', headers: { authorization: 'Bearer wrong' } });
  assert.equal(response.status, 401);

  response = await get('/api/refresh', { method: 'POST', headers: { authorization: 'Bearer secret' } });
  assert.equal(response.status, 202);

  // The refresh endpoint starts a background build; let it settle before the
  // temp directory cleanup hook runs, otherwise rmdir can race with a write.
  if (aggregator.running) await aggregator.running.catch(() => {});

  response = await get('/api/refresh', { method: 'GET' });
  assert.equal(response.status, 405);

  response = await get('/tvbox.json', { method: 'HEAD' });
  assert.equal(response.status, 200);
  assert.equal(response.body, '');
});

test('returns 503 before the first build', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const config = makeConfig(tmp, {
    settings: baseSettings(),
    sources: [{ id: 'one', name: '源一', urls: ['https://example.com/a.json'] }],
  });
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
  const aggregator = { isRunning: () => false, runOnce: async () => ({}) };
  const server = createHubServer({ config, aggregator, logger, metrics: new Metrics() });
  const address = await listen(server, { host: '127.0.0.1', port: 0 });
  const root = `http://127.0.0.1:${address.port}`;
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  );

  const tvbox = await fetch(`${root}/tvbox.json`);
  assert.equal(tvbox.status, 503);

  const health = await fetch(`${root}/healthz`);
  assert.equal(health.status, 503);

  const ready = await fetch(`${root}/readyz`);
  assert.equal(ready.status, 503);
});

test('hides refresh when no admin token is configured', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const config = makeConfig(tmp, {
    settings: baseSettings(),
    sources: [{ id: 'one', name: '源一', urls: ['https://example.com/a.json'] }],
  });
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
  const aggregator = { isRunning: () => false, runOnce: async () => ({}) };
  const server = createHubServer({ config, aggregator, logger, metrics: new Metrics() });
  const address = await listen(server, { host: '127.0.0.1', port: 0 });
  const root = `http://127.0.0.1:${address.port}`;
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  );

  const response = await fetch(`${root}/api/refresh`, { method: 'POST' });
  assert.equal(response.status, 403);
});
