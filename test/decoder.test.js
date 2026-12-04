import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { baseSettings, buildOnce, makeConfig, readJson, startUpstream, tempDir } from './helpers.js';
import {
  decodeConfigBuffer,
  decode2423,
  decodeImageWrapped,
  extractConfigKey,
} from '../src/lib/decoder.js';

function encrypt2423(text, key = '414', iv = '1796009903264') {
  const cipher = crypto.createCipheriv(
    'aes-128-cbc',
    Buffer.from(key.padEnd(16, '0')),
    Buffer.from(iv.padEnd(16, '0')),
  );
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([
    Buffer.from(`$#${key}#$`, 'latin1'),
    body,
    Buffer.from(iv, 'latin1'),
  ]).toString('hex');
}

function encryptEcb(text, key = 'secret') {
  const cipher = crypto.createCipheriv('aes-128-ecb', Buffer.from(key.padEnd(16, '0')), null);
  return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('hex');
}

const config = {
  spider: 'https://example.com/spider.jar',
  sites: [{ key: 'a', name: 'A', type: 3, api: 'csp_A' }],
};

test('passes plain JSON through', () => {
  const text = JSON.stringify(config);
  assert.equal(decodeConfigBuffer(Buffer.from(text), text), text);
});

test('decodes image/file prefix + base64 JSON', () => {
  const json = JSON.stringify(config);
  const buffer = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('TswYJXMV**'),
    Buffer.from(Buffer.from(json).toString('base64')),
  ]);
  const decoded = decodeImageWrapped(buffer);
  assert.deepEqual(JSON.parse(decoded), config);
});

test('decodes 2423 AES-CBC envelopes with comments', () => {
  const json = `// comment\n${JSON.stringify(config)}`;
  const encrypted = encrypt2423(json);
  const decoded = decode2423(encrypted);
  assert.match(decoded, /"sites"/);
  assert.deepEqual(JSON.parse(decoded.slice(decoded.indexOf('{'))), config);
});

test('decodes bare hex AES-ECB with an external key', () => {
  const json = JSON.stringify(config);
  const decoded = decodeConfigBuffer(Buffer.from(encryptEcb(json)), encryptEcb(json), 'secret');
  assert.deepEqual(JSON.parse(decoded), config);
});

test('extracts ;pk; keys from URLs', () => {
  assert.equal(extractConfigKey('https://example.com/a.json;pk;secret'), 'secret');
  assert.equal(extractConfigKey('https://example.com/a.json'), '');
});

test('loads an encrypted source end to end', async (t) => {
  const tmp = await tempDir();
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const encrypted = encrypt2423(JSON.stringify({ sites: [
    { key: 'enc1', name: '加密站点1', type: 1, api: 'https://cdn.example/1.xml' },
    { key: 'enc2', name: '加密站点2', type: 1, api: 'https://cdn.example/2.xml' },
  ] }));
  const upstream = await startUpstream({ '/enc.json': { body: encrypted } });
  t.after(() => upstream.close());

  const configFile = makeConfig(tmp, {
    settings: baseSettings({ aggregationMode: 'single' }),
    sources: [{ id: 'enc', name: '加密源', urls: [`${upstream.url}/enc.json`] }],
  });
  const { result } = await buildOnce(configFile);
  assert.equal(result.ok, true);
  assert.equal(result.status.totals.sites, 2);

  const tvbox = await readJson(path.join(tmp, 'dist', 'tvbox.json'));
  assert.deepEqual(tvbox.sites.map((site) => site.key), ['enc1', 'enc2']);
});
