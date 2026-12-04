import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { baseSettings, buildOnce, makeConfig, readJson, startUpstream, tempDir } from './helpers.js';

const cloud = (key) => ({
  key,
  name: key,
  type: 3,
  api: 'csp_Quark',
  ext: './lib/token.json$$$https://example.com',
});

test('rewrites all token refs to the on-device endpoint', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const upstream = await startUpstream({
    '/a.json': { body: { sites: [cloud('AQuark')] } },
    '/b.json': { body: { sites: [cloud('BQuark')] } },
  });
  t.after(() => upstream.close());
  await fs.mkdir(path.join(tmp, 'spider'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'spider', 'hub.jar'), 'jar');

  const config = makeConfig(tmp, {
    settings: baseSettings({
      aggregationMode: 'single',
      publicBaseUrl: 'https://hub.test',
      localToken: {
        enabled: true,
        url: 'http://127.0.0.1:15978/token.json',
        configUrl: 'http://127.0.0.1:15978/config',
      },
      configCenter: { enabled: true, name: '⚙ 聚合配置中心', jar: '', url: '' },
    }),
    sources: [
      { id: 'a', name: '源A', priority: 2, urls: [`${upstream.url}/a.json`] },
      { id: 'b', name: '源B', priority: 1, urls: [`${upstream.url}/b.json`] },
    ],
  });
  const { result } = await buildOnce(config);
  assert.equal(result.ok, true);

  const tvbox = await readJson(path.join(tmp, 'dist', 'tvbox.json'));
  assert.equal(tvbox.sites.find((s) => s.key === 'AQuark').ext, 'http://127.0.0.1:15978/token.json$$$https://example.com');
  const center = tvbox.sites.find((s) => s.key === 'hub-config');
  assert.equal(center.api, 'csp_Hub');
  assert.match(center.jar, /^https:\/\/hub\.test\/hub-[0-9a-f]{8}\.jar$/);
  assert.equal(center.ext, 'http://127.0.0.1:15978/config');

  const source = await readJson(path.join(tmp, 'dist', 'sources', 'b.json'));
  assert.equal(source.sites[0].ext, 'http://127.0.0.1:15978/token.json$$$https://example.com');
  assert.ok(source.sites.some((s) => s.key === 'hub-config'));
});
