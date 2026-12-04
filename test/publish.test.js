import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { baseSettings, buildOnce, makeConfig, readJson, startUpstream, tempDir } from './helpers.js';

const site = (key) => ({ key, name: key, type: 1, api: `https://cdn.example/${key}.xml` });

test('keeps build id stable when upstream content is unchanged', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const upstream = await startUpstream({
    '/a.json': { body: { sites: [site('a1')] }, headers: { etag: '"a1"' } },
  });
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings(),
    sources: [{ id: 'a', name: '源A', priority: 1, urls: [`${upstream.url}/a.json`] }],
  });
  const { result, aggregator } = await buildOnce(config);
  assert.equal(result.ok, true);
  const firstBuild = result.status.buildId;
  const firstBytes = await fs.readFile(path.join(tmp, 'dist', 'tvbox.json'), 'utf8');

  const second = await aggregator.runOnce({ force: false });
  assert.equal(second.ok, true);
  assert.equal(second.status.buildId, firstBuild);
  assert.equal(second.manifest.changed, false);
  assert.equal(await fs.readFile(path.join(tmp, 'dist', 'tvbox.json'), 'utf8'), firstBytes);
  assert.equal((await fs.readdir(path.join(tmp, 'dist', 'history'))).length, 1);
});

test('prunes history and index to the configured retention', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const routes = { '/a.json': { body: { sites: [site('a1')] } } };
  const upstream = await startUpstream(routes);
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings({ historyKeep: 2 }),
    sources: [{ id: 'a', name: '源A', priority: 1, urls: [`${upstream.url}/a.json`] }],
  });
  const { aggregator } = await buildOnce(config);

  for (let index = 2; index <= 5; index += 1) {
    routes['/a.json'] = { body: { sites: Array.from({ length: index }, (_, i) => site(`a${i}`)) } };
    const result = await aggregator.runOnce({ force: true });
    assert.equal(result.ok, true);
  }

  const history = await fs.readdir(path.join(tmp, 'dist', 'history'));
  assert.equal(history.length, 2);

  const indexFiles = await fs.readdir(path.join(tmp, 'dist', 'index'));
  assert.ok(indexFiles.length >= 2);

  const manifest = await readJson(path.join(tmp, 'dist', 'manifest.json'));
  assert.equal(manifest.totals.sites, 5);
  assert.ok(manifest.files['tvbox.json'].sha256);
  assert.ok(manifest.files['sources/a.json']);
});

test('publishes gzip variants for JSON artifacts', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const upstream = await startUpstream({ '/a.json': { body: { sites: [site('a1')] } } });
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings(),
    sources: [{ id: 'a', name: '源A', urls: [`${upstream.url}/a.json`] }],
  });
  await buildOnce(config);

  const stat = await fs.stat(path.join(tmp, 'dist', 'tvbox.json.gz'));
  assert.ok(stat.size > 0, 'tvbox.json.gz should exist');
  const raw = await fs.stat(path.join(tmp, 'dist', 'tvbox.json'));
  assert.ok(stat.size < raw.size, 'gzip should be smaller than the raw JSON');
});

test('removes a stale gzip when a source config shrinks below the threshold', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const routes = {
    '/a.json': { body: { sites: Array.from({ length: 12 }, (_, index) => site(`a${index}`)) } },
  };
  const upstream = await startUpstream(routes);
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings(),
    sources: [{ id: 'a', name: '源A', urls: [`${upstream.url}/a.json`] }],
  });
  const { aggregator } = await buildOnce(config);
  const gzPath = path.join(tmp, 'dist', 'sources', 'a.json.gz');
  await fs.access(gzPath);

  routes['/a.json'] = { body: { sites: [site('a1')] } };
  const second = await aggregator.runOnce({ force: true });
  assert.equal(second.ok, true);
  await assert.rejects(() => fs.access(gzPath), /ENOENT/);
});

test('injects an experimental config center line when enabled', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const upstream = await startUpstream({ '/a.json': { body: { sites: [site('a1')] } } });
  t.after(() => upstream.close());
  await fs.mkdir(path.join(tmp, 'spider'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'spider', 'hub.jar'), 'jar');

  const config = makeConfig(tmp, {
    settings: baseSettings({
      publicBaseUrl: 'https://hub.test',
      credentials: { enabled: true, file: 'config/credentials.json', path: 'credential', token: 's3cret' },
      configCenter: { enabled: true, name: '⚙ 聚合配置中心', jar: '', url: '' },
    }),
    sources: [{ id: 'a', name: '源A', urls: [`${upstream.url}/a.json`] }],
  });
  await buildOnce(config);
  const tvbox = await readJson(path.join(tmp, 'dist', 'tvbox.json'));
  const center = tvbox.sites.find((item) => item.key === 'hub-config');
  assert.equal(center.api, 'csp_Hub');
  assert.match(center.jar, /^https:\/\/hub\.test\/hub-[0-9a-f]{8}\.jar$/);
  assert.equal(center.ext, 'https://hub.test/config/s3cret');
  assert.ok(await fs.stat(path.join(tmp, 'dist', 'hub.jar')));
});
