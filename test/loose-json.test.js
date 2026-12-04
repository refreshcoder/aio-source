import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanJson, parseLooseJson } from '../src/lib/loose-json.js';

test('parses BOM, comments and trailing commas', () => {
  const text = `\uFEFF{
    // leading comment
    "spider": "https://example.com/spider.jar;md5;abc",
    "sites": [
      { "key": "a", "name": "A", "type": 3, "api": "csp_A" }, /* inline */
    ],
  }`;
  const parsed = parseLooseJson(text);
  assert.equal(parsed.sites.length, 1);
  assert.equal(parsed.sites[0].api, 'csp_A');
});

test('keeps // inside string values', () => {
  const parsed = parseLooseJson('{"url":"https://example.com/a//b","x":1}');
  assert.equal(parsed.url, 'https://example.com/a//b');
});

test('escapes raw control characters inside strings', () => {
  const text = '{"name":"line1\nline2","tab":"a\tb"}';
  const parsed = parseLooseJson(text);
  assert.equal(parsed.name, 'line1\nline2');
  assert.equal(parsed.tab, 'a\tb');
});

test('does not treat escaped quotes as string terminators', () => {
  const parsed = parseLooseJson('{"name":"a \\"quoted\\" value","x":2}');
  assert.equal(parsed.name, 'a "quoted" value');
});

test('removes block comments without swallowing following content', () => {
  const cleaned = cleanJson('{"a":1,/* c */"b":2}');
  assert.deepEqual(JSON.parse(cleaned), { a: 1, b: 2 });
});

test('throws a helpful error for broken JSON', () => {
  assert.throws(() => parseLooseJson('{"a":'), /无法解析 JSON/);
});

test('handles empty and whitespace-only input as an error', () => {
  assert.throws(() => parseLooseJson('   '), /无法解析 JSON/);
});
