import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeParts } from '../src/lib/merge.js';
import { spiderIdentity } from '../src/lib/normalize.js';

function part({ id, priority, spider = '', sites, parses = [], lives = [], stale = false, name = id }) {
  return {
    sourceId: id,
    sourceName: name,
    priority,
    name,
    stale,
    spiderKey: spiderIdentity(spider).key,
    spiderUrl: spider,
    config: { ...(spider ? { spider } : {}), sites, ...(parses.length ? { parses } : {}), ...(lives.length ? { lives } : {}) },
  };
}

function site(key, { name = key, api = `csp_${key}`, type = 3, ext } = {}) {
  return { key, name, type, api, ...(ext ? { ext } : {}) };
}

const xml = (key, name = key) => site(key, { name, api: `https://cdn.example/${key}.xml`, type: 1 });

test('merges by priority, keeps first key and dedupes name+api fingerprints', () => {
  const parts = [
    part({ id: 'high', priority: 100, spider: 'https://a/spider.jar', sites: [site('dup'), xml('x1')] }),
    part({
      id: 'low',
      priority: 10,
      spider: 'https://b/spider.jar',
      sites: [site('dup'), site('other'), site('same-name', { name: '相同', api: 'https://x/api' })],
    }),
    part({
      id: 'third',
      priority: 5,
      sites: [site('same-name-2', { name: '相同', api: 'https://x/api' })],
    }),
  ];
  const { config, stats } = mergeParts(parts, { spiderStrategy: 'all' });
  assert.deepEqual(
    config.sites.map((item) => item.key),
    ['dup', 'x1', 'other', 'same-name'],
  );
  assert.equal(stats.duplicatesDropped, 2);
  assert.equal(config.sites[0].name, 'dup'); // higher priority source wins
});

test('compatible strategy keeps XML sites from all spiders but only the primary csp group', () => {
  const parts = [
    part({
      id: 'a',
      priority: 100,
      spider: 'https://a/spider.jar',
      sites: [site('a_csp'), xml('a_xml')],
    }),
    part({
      id: 'b',
      priority: 90,
      spider: 'https://b/spider.jar',
      sites: [site('b_csp'), xml('b_xml')],
    }),
  ];
  const { config, stats } = mergeParts(parts, { spiderStrategy: 'compatible' });
  const keys = config.sites.map((item) => item.key).sort();
  assert.deepEqual(keys, ['a_csp', 'a_xml', 'b_xml']);
  assert.equal(stats.excludedBySpider, 1);
  assert.equal(config.spider, 'https://a/spider.jar');
});

test('all strategy keeps every site but still picks one spider', () => {
  const parts = [
    part({ id: 'a', priority: 100, spider: 'https://a/spider.jar', sites: [site('a_csp')] }),
    part({ id: 'b', priority: 90, spider: 'https://b/spider.jar', sites: [site('b_csp')] }),
  ];
  const { config, stats } = mergeParts(parts, { spiderStrategy: 'all' });
  assert.equal(config.sites.length, 2);
  assert.equal(stats.excludedBySpider, 0);
  assert.equal(config.spider, 'https://a/spider.jar');
});

test('picks the spider group with the most dependent sites', () => {
  const parts = [
    part({ id: 'small', priority: 999, spider: 'https://a/spider.jar', sites: [site('a1')] }),
    part({
      id: 'big',
      priority: 1,
      spider: 'https://b/spider.jar',
      sites: [site('b1'), site('b2'), site('b3'), xml('x')],
    }),
  ];
  const { config, stats } = mergeParts(parts, { spiderStrategy: 'compatible' });
  assert.equal(config.spider, 'https://b/spider.jar');
  assert.equal(stats.excludedBySpider, 1);
  assert.deepEqual(config.sites.map((item) => item.key).sort(), ['b1', 'b2', 'b3', 'x']);
});

test('merges parses, lives, flags, doh and headers deterministically', () => {
  const parts = [
    part({
      id: 'a',
      priority: 100,
      sites: [xml('a')],
      parses: [{ name: 'p1', type: 1, url: 'https://p/1' }],
      lives: [{ name: 'l1', url: 'https://l/1' }],
    }),
    part({
      id: 'b',
      priority: 90,
      sites: [xml('b')],
      parses: [
        { name: 'p1-dup', type: 1, url: 'https://p/1' },
        { name: 'p2', type: 1, url: 'https://p/2' },
      ],
      lives: [{ name: 'l1-dup', url: 'https://l/1' }, { name: 'l2', url: 'https://l/2' }],
    }),
  ];
  parts[0].config.flags = ['flag1'];
  parts[1].config.flags = ['flag1', 'flag2'];
  parts[0].config.doh = ['https://dns/1'];
  parts[1].config.doh = ['https://dns/1', 'https://dns/2'];
  parts[0].config.headers = { 'User-Agent': 'a' };
  parts[1].config.headers = { 'User-Agent': 'b', Referer: 'b' };

  const { config } = mergeParts(parts, {});
  assert.equal(config.parses.length, 2);
  assert.equal(config.lives.length, 2);
  assert.deepEqual(config.flags, ['flag1', 'flag2']);
  assert.deepEqual(config.doh, ['https://dns/1', 'https://dns/2']);
  assert.deepEqual(config.headers, { 'User-Agent': 'a', Referer: 'b' });
});

test('is deterministic regardless of input order', () => {
  const parts = [
    part({ id: 'a', priority: 100, spider: 'https://a/spider.jar', sites: [site('a1'), xml('a2')] }),
    part({ id: 'b', priority: 90, spider: 'https://b/spider.jar', sites: [site('b1'), xml('b2')] }),
    part({ id: 'c', priority: 80, sites: [xml('c1')] }),
  ];
  const first = mergeParts(parts, { spiderStrategy: 'compatible' });
  const second = mergeParts([...parts].reverse(), { spiderStrategy: 'compatible' });
  assert.equal(first.meta.contentHash, second.meta.contentHash);
  assert.deepEqual(first.config, second.config);
});

test('caps site count and reports truncation', () => {
  const sites = Array.from({ length: 10 }, (_, index) => xml(`s${index}`));
  const { config, stats } = mergeParts([part({ id: 'a', priority: 1, sites })], { maxSites: 4 });
  assert.equal(config.sites.length, 4);
  assert.equal(stats.truncated, true);
});

test('throws when nothing can be merged', () => {
  assert.throws(() => mergeParts([], {}), /没有可合并的源/);
});
