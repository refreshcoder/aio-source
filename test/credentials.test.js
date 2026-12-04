import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { baseSettings, buildOnce, makeConfig, readJson, startUpstream, tempDir } from './helpers.js';
import { credentialPath, rewriteCredentialExt, rewriteConfigCredentials } from '../src/lib/credentials.js';
import { createHubServer, listen } from '../src/lib/server.js';
import { Metrics } from '../src/lib/metrics.js';

test('rewrites only token.json segments in ext', () => {
  const url = 'https://hub.test/credential/secret/token.json';
  assert.equal(
    rewriteCredentialExt('./lib/token.json$$$https://site.example$$$noproxy', url),
    `${url}$$$https://site.example$$$noproxy`,
  );
  assert.equal(rewriteCredentialExt('{"key":"x"}', url), '{"key":"x"}');
  const config = {
    sites: [
      { key: 'a', ext: './token.json$$$x' },
      { key: 'b', ext: '{"cookie":""}' },
    ],
  };
  const rewritten = rewriteConfigCredentials(config, url);
  assert.equal(rewritten.sites[0].ext, `${url}$$$x`);
  assert.equal(rewritten.sites[1].ext, config.sites[1].ext);
  assert.equal(config.sites[0].ext, './token.json$$$x', 'does not mutate input');
});

test('builds a secret credential path', () => {
  assert.equal(credentialPath({ credentials: { path: 'credential', token: 'abc' } }), '/credential/abc/token.json');
  assert.equal(credentialPath({ credentials: { path: 'credential', token: '' } }), '/credential/token.json');
});

test('injects the shared credential URL into opt-in sources', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const upstream = await startUpstream({
    '/a.json': {
      body: {
        sites: [
          { key: 'cloud', name: '网盘', type: 3, api: 'csp_Cloud', ext: './lib/token.json$$$https://site.example' },
          { key: 'plain', name: '普通', type: 1, api: 'https://cdn.example/tv.xml' },
        ],
      },
    },
  });
  t.after(() => upstream.close());

  const config = makeConfig(tmp, {
    settings: baseSettings({
      aggregationMode: 'single',
      credentials: { enabled: true, file: 'config/credentials.json', path: 'credential', token: 's3cret' },
    }),
    sources: [
      {
        id: 'a',
        name: '源A',
        urls: [`${upstream.url}/a.json`],
        allowCredentials: true,
      },
    ],
  });
  const { result } = await buildOnce(config);
  assert.equal(result.ok, true);

  const url = 'http://hub.test/credential/s3cret/token.json';
  const tvbox = await readJson(path.join(tmp, 'dist', 'tvbox.json'));
  assert.equal(tvbox.sites.find((site) => site.key === 'cloud').ext, `${url}$$$https://site.example`);
  assert.equal(tvbox.sites.find((site) => site.key === 'plain').ext, undefined);

  const source = await readJson(path.join(tmp, 'dist', 'sources', 'a.json'));
  assert.equal(source.sites.find((site) => site.key === 'cloud').ext, `${url}$$$https://site.example`);
});

test('serves the credential file only at the secret path', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));

  const config = makeConfig(tmp, {
    settings: baseSettings({
      credentials: {
        enabled: true,
        file: 'config/credentials.json',
        path: 'credential',
        token: 's3cret',
      },
    }),
    sources: [{ id: 'a', name: 'A', urls: ['https://example.com/a.json'] }],
  });
  await fs.mkdir(path.join(tmp, 'config'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'config', 'credentials.json'), '{"token":"","quark_cookie":""}');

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

  const ok = await fetch(`${root}/credential/s3cret/token.json`);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { token: '', quark_cookie: '' });
  assert.equal((await fetch(`${root}/credential/wrong/token.json`)).status, 404);
});

test('serves the token manager only with the configured secret', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const config = makeConfig(tmp, {
    settings: baseSettings({
      credentials: { enabled: true, file: 'config/credentials.json', path: 'credential', token: 's3cret' },
    }),
    sources: [{ id: 'a', name: 'A', urls: ['https://example.com/a.json'] }],
  });
  await fs.mkdir(path.join(tmp, 'config'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'config', 'credentials.json'), '{"quark_cookie":"old"}');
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

  let response = await fetch(`${root}/config/s3cret`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /网盘 Token/);
  assert.equal((await fetch(`${root}/config/wrong`)).status, 404);

  response = await fetch(`${root}/api/credentials?token=s3cret`);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).credentials, { quark_cookie: 'old' });

  response = await fetch(`${root}/api/credentials`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 's3cret', credentials: { quark_cookie: 'new' } }),
  });
  assert.equal(response.status, 200);
  const saved = JSON.parse(await fs.readFile(path.join(tmp, 'config', 'credentials.json'), 'utf8'));
  assert.deepEqual(saved, { quark_cookie: 'new' });

  response = await fetch(`${root}/api/credentials`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'wrong', credentials: { quark_cookie: 'x' } }),
  });
  assert.equal(response.status, 404);
});
