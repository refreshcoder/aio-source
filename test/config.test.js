import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildConfig, loadConfig } from '../src/lib/config.js';

const base = {
  sources: [{ id: 'a', name: 'A', urls: ['https://example.com/a.json'] }],
};

test('rejects string booleans that would silently disable guards', () => {
  assert.throws(
    () => buildConfig({ ...base, settings: { allowPrivateHosts: 'false' } }),
    /allowPrivateHosts 必须是布尔值/,
  );
  assert.throws(
    () => buildConfig({ ...base, settings: { server: { trustProxy: 'false' } } }),
    /trustProxy 必须是布尔值/,
  );
});

test('rejects impossible cross-field limits', () => {
  assert.throws(
    () => buildConfig({ ...base, settings: { minSitesPerSource: 100, maxSitesPerSource: 10 } }),
    /minSitesPerSource/,
  );
  assert.throws(
    () => buildConfig({ ...base, settings: { maxNestedDepth: 0 } }),
    /maxNestedDepth/,
  );
});

test('applies environment overrides', () => {
  const config = buildConfig(base, {
    env: {
      TVBOXHUB_PORT: '9090',
      TVBOXHUB_HOST: '0.0.0.0',
      TVBOXHUB_REFRESH_MINUTES: '15',
      TVBOXHUB_TOKEN: 'secret',
      TVBOXHUB_PUBLIC_BASE_URL: 'https://tv.example.com/',
    },
  });
  assert.equal(config.settings.server.port, 9090);
  assert.equal(config.settings.server.host, '0.0.0.0');
  assert.equal(config.settings.refreshIntervalMinutes, 15);
  assert.equal(config.settings.server.adminToken, 'secret');
  assert.equal(config.settings.publicBaseUrl, 'https://tv.example.com');
});

test('loads JSONC config files', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tvboxhub-config-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'sources.json');
  await fs.writeFile(
    file,
    `{
      // comment
      "settings": { "server": { "port": 8123 } },
      "sources": [{ "id": "a", "name": "A", "urls": ["https://example.com/a.json"] }],
    }`,
  );
  const config = await loadConfig({ file, cwd: tmp, env: {} });
  assert.equal(config.settings.server.port, 8123);
  assert.equal(config.sources.length, 1);
});

test('extracts ;pk; config keys and strips them from URLs', () => {
  const config = buildConfig({
    sources: [{ id: 'a', name: 'A', urls: ['https://example.com/a.json;pk;secret'] }],
  });
  assert.equal(config.sources[0].urls[0], 'https://example.com/a.json');
  assert.equal(config.sources[0].configKey, 'secret');
});

test('rejects duplicate ids and unsupported protocols', () => {
  assert.throws(
    () =>
      buildConfig({
        sources: [
          { id: 'a', name: 'A', urls: ['https://example.com/a.json'] },
          { id: 'a', name: 'A2', urls: ['https://example.com/b.json'] },
        ],
      }),
    /重复/,
  );
  assert.throws(
    () => buildConfig({ sources: [{ id: 'a', name: 'A', urls: ['file:///etc/passwd'] }] }),
    /缺少合法的 urls/,
  );
});
