import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractUrlEntries,
  isMultiConfig,
  isSpiderDependent,
  normalizeSingleConfig,
  resolveSpider,
  spiderIdentity,
} from '../src/lib/normalize.js';

test('normalizes a single config and resolves relative URLs', () => {
  const raw = {
    spider: './spider.jar;md5;abc',
    wallpaper: './wall.jpg',
    sites: [
      { key: 'a', name: 'A', type: '3', api: 'csp_A' },
      { key: 'b', name: 'B', type: 1, api: './xml/b.xml' },
    ],
    parses: [{ name: 'p', type: 1, url: './parse?url=' }],
    lives: [{ name: 'l', url: './live.m3u' }],
  };
  const { config, stats, warnings } = normalizeSingleConfig(raw, {
    baseUrl: 'https://example.com/tv/config.json',
    settings: {},
  });
  assert.equal(stats.sites, 2);
  assert.equal(config.spider, 'https://example.com/tv/spider.jar;md5;abc');
  assert.equal(config.wallpaper, 'https://example.com/tv/wall.jpg');
  assert.equal(config.sites[1].api, 'https://example.com/tv/xml/b.xml');
  assert.equal(config.parses[0].url, 'https://example.com/tv/parse?url=');
  assert.equal(config.lives[0].url, 'https://example.com/tv/live.m3u');
  assert.deepEqual(warnings, []);
});

test('generates keys, coerces types and preserves unknown site fields', () => {
  const { config, warnings } = normalizeSingleConfig(
    {
      sites: [
        { name: '无 key', type: '1', api: 'https://example.com/tv.xml', custom: { a: 1 }, searchable: 0 },
        { key: 'bad', name: '坏类型', type: 99, api: 'csp_X' },
        { key: 'noapi', name: '无 api' },
      ],
    },
    { baseUrl: 'https://example.com/config.json', settings: {} },
  );
  assert.equal(config.sites.length, 1);
  assert.match(config.sites[0].key, /^auto_/);
  assert.equal(config.sites[0].type, 1);
  assert.deepEqual(config.sites[0].custom, { a: 1 });
  assert.equal(config.sites[0].searchable, 0);
  assert.equal(warnings.length, 4);
});

test('infers a missing site type from the api', () => {
  const { config } = normalizeSingleConfig(
    {
      sites: [
        { key: 'xml', name: 'XML', api: 'https://example.com/tv.xml' },
        { key: 'js', name: 'JS', api: 'https://example.com/drpy.js' },
        { key: 'csp', name: 'CSP', api: 'csp_Thing' },
      ],
    },
    { settings: {} },
  );
  assert.equal(config.sites[0].type, 1);
  assert.equal(config.sites[1].type, 3);
  assert.equal(config.sites[2].type, 3);
});

test('resolves relative site ext paths but leaves inline ext intact', () => {
  const { config } = normalizeSingleConfig(
    {
      sites: [
        { key: 'a', name: 'A', type: 3, api: 'csp_A', ext: './js/a.js' },
        { key: 'b', name: 'B', type: 3, api: 'csp_B', ext: '{"key":"x"}' },
      ],
    },
    { baseUrl: 'https://example.com/tv/config.json', settings: {} },
  );
  assert.equal(config.sites[0].ext, 'https://example.com/tv/js/a.js');
  assert.equal(config.sites[1].ext, '{"key":"x"}');
});

test('deduplicates site keys inside one source', () => {
  const { config, stats } = normalizeSingleConfig(
    {
      sites: [
        { key: 'same', name: 'A', type: 3, api: 'csp_A' },
        { key: 'same', name: 'B', type: 3, api: 'csp_B' },
      ],
    },
    { settings: {} },
  );
  assert.equal(config.sites.length, 1);
  assert.equal(stats.duplicateSites, 1);
});

test('throws when a config has no usable sites', () => {
  assert.throws(() => normalizeSingleConfig({ sites: [] }, { settings: {} }), /没有任何可用站点/);
  assert.throws(() => normalizeSingleConfig({ sites: [{ name: 'x' }] }, { settings: {} }), /没有任何可用站点/);
});

test('accepts a bare array of sites', () => {
  const { config } = normalizeSingleConfig([{ key: 'a', name: 'A', type: 1, api: 'http://x/tv.xml' }], {
    settings: {},
  });
  assert.equal(config.sites.length, 1);
});

test('detects multi-warehouse documents and resolves child URLs', () => {
  const raw = {
    urls: [
      { name: 'child', url: './child.json' },
      'https://other.example/tv.json',
      { name: 'bad', url: 'ftp://x/y' },
      { name: 'dupe', url: './child.json' },
    ],
  };
  assert.equal(isMultiConfig(raw), true);
  const entries = extractUrlEntries(raw, 'https://example.com/tv/multi.json');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].url, 'https://example.com/tv/child.json');
  assert.equal(entries[1].url, 'https://other.example/tv.json');
});

test('treats configs with sites as single even if urls is present', () => {
  assert.equal(isMultiConfig({ sites: [{ key: 'a' }], urls: [{ url: 'https://x/y' }] }), false);
});

test('resolves spider values but keeps md5 suffix', () => {
  assert.equal(
    resolveSpider('./spider.jar;md5;deadbeef', 'https://a.example/x/config.json'),
    'https://a.example/x/spider.jar;md5;deadbeef',
  );
  assert.equal(resolveSpider('csp_Spider', 'https://a.example/'), 'csp_Spider');
  assert.equal(resolveSpider('', 'https://a.example/'), undefined);
});

test('spider identity ignores protocol and query, keeps host and path', () => {
  assert.equal(spiderIdentity('https://a.example/spider.jar?t=1;md5;x').key, 'a.example/spider.jar');
  assert.equal(spiderIdentity('').key, 'none');
});

test('detects spider dependent sites', () => {
  assert.equal(isSpiderDependent({ type: 3, api: 'csp_X' }), true);
  assert.equal(isSpiderDependent({ type: 3, api: 'https://x/y.js' }), false);
  assert.equal(isSpiderDependent({ type: 1, api: 'https://x/y.xml' }), false);
  assert.equal(isSpiderDependent({ type: 4, api: 'https://player' }), false);
});
