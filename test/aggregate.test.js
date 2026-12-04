import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import path from 'node:path';
import { baseSettings, buildOnce, makeConfig, readJson, startUpstream, tempDir } from './helpers.js';

const xml = (key, host = 'cdn.example') => ({ key, name: key, type: 1, api: `https://${host}/${key}.xml` });

test('builds, publishes, then serves last-known-good when upstreams die', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const upstream = await startUpstream({
    '/a.json': {
      body: { sites: [xml('a1'), xml('a2')] },
      headers: { etag: '"a-v1"' },
    },
    '/b.json': { body: { sites: [xml('b1')] }, headers: { etag: '"b-v1"' } },
  });

  const config = makeConfig(tmp, {
    settings: baseSettings(),
    sources: [
      { id: 'alpha', name: '源A', priority: 100, urls: [`${upstream.url}/a.json`] },
      { id: 'beta', name: '源B', priority: 90, urls: [`${upstream.url}/b.json`] },
    ],
  });

  const { result, aggregator } = await buildOnce(config);
  assert.equal(result.ok, true);
  assert.equal(result.status.totals.sites, 3);
  assert.equal(result.status.totals.healthy, 2);

  const tvboxPath = path.join(tmp, 'dist', 'tvbox.json');
  const tvbox = await readJson(tvboxPath);
  assert.deepEqual(tvbox.sites.map((site) => site.key), ['a1', 'a2', 'b1']);
  assert.ok(tvbox._meta.buildId);
  assert.equal(tvbox._meta.stats.sites, 3);

  const multi = await readJson(path.join(tmp, 'dist', 'multi.json'));
  assert.equal(multi.urls[0].url, 'http://hub.test/tvbox.json');
  assert.deepEqual(multi.urls.slice(1).map((item) => item.url), [
    'http://hub.test/sources/alpha.json',
    'http://hub.test/sources/beta.json',
  ]);

  // Upstreams go away: the cache keeps the config alive and sources go degraded.
  await upstream.close();
  const second = await aggregator.runOnce({ force: true });
  assert.equal(second.ok, true);
  assert.equal(second.status.totals.sites, 3);
  assert.equal(second.status.totals.degraded, 2);
  assert.equal(second.status.totals.failed, 0);
  assert.equal(second.manifest.changed, true, 'stale metadata is part of the published payload');
  assert.notEqual(second.status.buildId, result.status.buildId);

  const stillThere = await readJson(tvboxPath);
  assert.deepEqual(stillThere.sites.map((site) => site.key), ['a1', 'a2', 'b1']);

  // Expire the caches: no source left, build fails but the old artifact survives.
  const before = await fs.readFile(tvboxPath, 'utf8');
  for (const id of ['alpha', 'beta']) {
    const cachePath = path.join(tmp, 'data', 'cache', `${id}.json`);
    const cache = await readJson(cachePath);
    cache.checkedAt = new Date(Date.now() - 100 * 3600_000).toISOString();
    await fs.writeFile(cachePath, JSON.stringify(cache));
  }
  const third = await aggregator.runOnce({ force: true });
  assert.equal(third.ok, false);
  assert.equal((await fs.readFile(tvboxPath, 'utf8')), before);

  const status = await readJson(path.join(tmp, 'dist', 'status.json'));
  assert.equal(status.ok, false);
  assert.match(status.error, /所有源均不可用/);
  assert.equal(status.buildId, stillThere._meta.buildId, 'failure keeps the previous build id');
  assert.equal(status.generatedAt, stillThere._meta.generatedAt, 'failure keeps the last successful timestamp');

  const badge = await readJson(path.join(tmp, 'dist', 'badge.json'));
  assert.equal(badge.color, 'red');
  const gzStatus = JSON.parse(
    zlib.gunzipSync(await fs.readFile(path.join(tmp, 'dist', 'status.json.gz'))).toString('utf8'),
  );
  assert.equal(gzStatus.ok, false);
});

test('partial multi keeps the previous complete cache and stays degraded', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const multiBody = { urls: [{ name: 'A', url: './a.json' }, { name: 'B', url: './b.json' }] };
  const routes = {
    '/multi.json': { body: multiBody },
    '/a.json': { body: { sites: [xml('a1')] } },
    '/b.json': { body: { sites: [xml('b1')] } },
  };
  const upstream = await startUpstream(routes);
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings(),
    sources: [{ id: 'parent', name: '多仓', priority: 1, urls: [`${upstream.url}/multi.json`] }],
  });
  const { result, aggregator } = await buildOnce(config);
  assert.equal(result.status.totals.sites, 2);

  // Child B starts failing: the aggregate must keep both children and mark
  // the source degraded, not silently shrink the cache.
  routes['/b.json'] = { status: 503, body: 'down' };
  const second = await aggregator.runOnce({ force: true });
  assert.equal(second.status.totals.sites, 2);
  assert.equal(second.status.totals.degraded, 1);
  // The published config is unchanged (same children), so the build id stays.
  assert.equal(second.manifest.changed, false);
  assert.equal(second.status.buildId, result.status.buildId);

  const cache = await readJson(path.join(tmp, 'data', 'cache', 'parent.json'));
  assert.equal(cache.parts.length, 2);
  assert.equal(cache.partial, true);

  // A later 304 must report degraded (partial cache), never healthy.
  const statePath = path.join(tmp, 'data', 'state.json');
  const state = await readJson(statePath);
  state.sources.parent.etag = '"m1"';
  state.sources.parent.activeUrl = `${upstream.url}/multi.json`;
  await fs.writeFile(statePath, JSON.stringify(state));
  routes['/multi.json'] = (req, res) => {
    if (req.headers['if-none-match'] === '"m1"') {
      res.writeHead(304, { etag: '"m1"' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(multiBody));
  };

  const third = await aggregator.runOnce({ force: false });
  assert.equal(third.status.totals.sites, 2);
  assert.equal(third.status.totals.degraded, 1);
  assert.equal(third.status.sources[0].status, 'degraded');
});

test('single mode publishes one complete config and keeps every leaf in multi.json', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const upstream = await startUpstream({
    '/a.json': { body: { spider: 'https://a.example/spider.jar', sites: [xml('a1'), xml('a2')] } },
    '/b.json': { body: { spider: 'https://b.example/spider.jar', sites: [xml('b1'), xml('b2'), xml('b3')] } },
  });
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings({ aggregationMode: 'single' }),
    sources: [
      { id: 'a', name: '源A', priority: 100, urls: [`${upstream.url}/a.json`] },
      { id: 'b', name: '源B', priority: 90, urls: [`${upstream.url}/b.json`] },
    ],
  });
  const { result } = await buildOnce(config);
  assert.equal(result.ok, true);
  const tvbox = await readJson(path.join(tmp, 'dist', 'tvbox.json'));
  assert.equal(tvbox._meta.mode, 'single');
  assert.equal(tvbox._meta.selected.sourceId, 'a');
  assert.deepEqual(tvbox.sites.map((site) => site.key), ['a1', 'a2']);
  assert.equal(tvbox.spider, 'https://a.example/spider.jar');
  assert.equal(result.status.totals.sites, 2);
  assert.equal(result.status.totals.availableSites, 5);
  assert.equal(result.status.totals.leaves, 2);
  assert.ok(tvbox.tvboxDesktop.home.sections.length > 0);
  assert.equal(tvbox.sites[0].key, tvbox.tvboxDesktop.home.sections[0].site);

  const home = await readJson(path.join(tmp, 'dist', 'home.json'));
  assert.equal(home._meta.scope, 'home');
  assert.equal(home.sites.length, home.tvboxDesktop.home.sections.length);

  const multi = await readJson(path.join(tmp, 'dist', 'multi.json'));
  assert.deepEqual(multi.urls.map((item) => item.url), [
    'http://hub.test/tvbox.json',
    'http://hub.test/sources/a.json',
    'http://hub.test/sources/b.json',
  ]);

  const tree = await readJson(path.join(tmp, 'dist', 'tree.json'));
  assert.equal(tree.mode, 'single');
  assert.equal(tree.selected.sourceId, 'a');
  assert.equal(tree.sources.find((source) => source.id === 'a').tree.kind, 'single');
});

test('uses conditional GET and reuses the cache on 304', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  let notModified = 0;
  const upstream = await startUpstream({
    '/a.json': (req, res) => {
      if (req.headers['if-none-match'] === '"v1"') {
        notModified += 1;
        res.writeHead(304, { etag: '"v1"' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', etag: '"v1"' });
      res.end(JSON.stringify({ sites: [xml('a1')] }));
    },
  });
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings(),
    sources: [{ id: 'alpha', name: '源A', priority: 1, urls: [`${upstream.url}/a.json`] }],
  });
  const { result, aggregator } = await buildOnce(config);
  assert.equal(result.ok, true);

  const second = await aggregator.runOnce({ force: false });
  assert.equal(second.ok, true);
  assert.equal(notModified, 1);
  assert.equal(second.status.totals.healthy, 1);
});

test('expands a multi-warehouse source and publishes child configs', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const upstream = await startUpstream({
    '/multi.json': {
      body: { urls: [{ name: '子仓', url: './child.json' }] },
    },
    '/child.json': {
      body: { sites: [xml('c1'), xml('c2')], spider: 'https://cdn.example/spider.jar' },
    },
  });
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings(),
    sources: [{ id: 'parent', name: '多仓', priority: 1, urls: [`${upstream.url}/multi.json`] }],
  });
  const { result } = await buildOnce(config);
  assert.equal(result.ok, true);
  assert.equal(result.status.totals.sites, 2);

  const tvbox = await readJson(path.join(tmp, 'dist', 'tvbox.json'));
  assert.deepEqual(tvbox.sites.map((site) => site.key), ['c1', 'c2']);

  const parent = await readJson(path.join(tmp, 'dist', 'sources', 'parent.json'));
  assert.equal(parent.urls.length, 1);
  assert.equal(parent.urls[0].name, '子仓');
  assert.match(parent.urls[0].url, /^http:\/\/hub\.test\/sources\/parent\//);

  const childFile = parent.urls[0].url.replace('http://hub.test/', '');
  const child = await readJson(path.join(tmp, 'dist', childFile));
  assert.deepEqual(child.sites.map((site) => site.key), ['c1', 'c2']);
});

test('marks a multi source degraded when only some children load', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const upstream = await startUpstream({
    '/multi.json': {
      body: {
        urls: [
          { name: '好的', url: './good.json' },
          { name: '坏的', url: './missing.json' },
        ],
      },
    },
    '/good.json': { body: { sites: [xml('g1')] } },
  });
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings(),
    sources: [{ id: 'parent', name: '多仓', priority: 1, urls: [`${upstream.url}/multi.json`] }],
  });
  const { result } = await buildOnce(config);
  assert.equal(result.ok, true);
  assert.equal(result.status.totals.degraded, 1);
  assert.equal(result.status.totals.sites, 1);
});

test('caps the total number of child configs per source', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const upstream = await startUpstream({
    '/multi.json': {
      body: {
        urls: [
          { name: 'A', url: './a.json' },
          { name: 'B', url: './b.json' },
          { name: 'C', url: './c.json' },
        ],
      },
    },
    '/a.json': { body: { sites: [xml('a1')] } },
    '/b.json': { body: { sites: [xml('b1')] } },
    '/c.json': { body: { sites: [xml('c1')] } },
  });
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings({ maxChildrenPerSource: 2 }),
    sources: [{ id: 'parent', name: '多仓', priority: 1, urls: [`${upstream.url}/multi.json`] }],
  });
  const { result } = await buildOnce(config);
  assert.equal(result.ok, true);
  assert.equal(result.status.totals.sites, 2);
  assert.equal(result.status.totals.degraded, 1);
});

test('opens the circuit and skips dead sources on the next run', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  let hits = 0;
  const upstream = await startUpstream({
    '/dead.json': (req, res) => {
      hits += 1;
      res.writeHead(500);
      res.end('down');
    },
  });
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings({ fetchRetries: 0, breaker: { failureThreshold: 1, cooldownMinutes: 10 } }),
    sources: [{ id: 'dead', name: '坏源', priority: 1, urls: [`${upstream.url}/dead.json`] }],
  });

  const { result, aggregator } = await buildOnce(config);
  assert.equal(result.ok, false);
  assert.equal(hits, 1);

  const state = await readJson(path.join(tmp, 'data', 'state.json'));
  assert.equal(state.sources.dead.status, 'failed');
  assert.ok(state.sources.dead.openUntil > Date.now());

  const second = await aggregator.runOnce({ force: false });
  assert.equal(second.ok, false);
  assert.equal(hits, 1, 'circuit breaker should avoid another request');
});
