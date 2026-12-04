import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildProfiles,
  buildSelectionConfig,
  decodeSelection,
  encodeSelection,
} from '../src/lib/profiles.js';

test('round-trips selection tokens', () => {
  const multi = encodeSelection({ mode: 'multi', ids: ['sources/a.json', 'sources/b/c.json'] });
  assert.deepEqual(decodeSelection(multi), { mode: 'multi', ids: ['sources/a.json', 'sources/b/c.json'] });
  const single = encodeSelection({ mode: 'single', ids: ['sources/a.json'] });
  assert.equal(decodeSelection(single).mode, 'single');
  const all = encodeSelection({ mode: 'all', ids: [] });
  assert.deepEqual(decodeSelection(all), { mode: 'all', ids: [] });
  assert.throws(() => decodeSelection('bad token!'), /无效/);
  assert.throws(() => decodeSelection(Buffer.from('{"v":99}').toString('base64url')), /版本/);
});

test('builds a multi config from selected entries', () => {
  const catalog = {
    entries: [
      { id: 'tvbox.json', selectable: false, name: '推荐', url: 'https://hub/tvbox.json' },
      { id: 'sources/a.json', selectable: true, name: 'A', url: 'https://hub/sources/a.json' },
      { id: 'sources/b.json', selectable: true, name: 'B', url: 'https://hub/sources/b.json' },
    ],
  };
  assert.equal(buildSelectionConfig({ catalog, mode: 'single', ids: ['sources/a.json'] }).urls.length, 1);
  assert.equal(buildSelectionConfig({ catalog, mode: 'multi', ids: ['sources/a.json', 'sources/b.json'] }).urls.length, 2);
  assert.equal(buildSelectionConfig({ catalog, mode: 'all' }).urls.length, 2);
  assert.throws(() => buildSelectionConfig({ catalog, mode: 'single', ids: ['sources/a.json', 'sources/b.json'] }), /只能/);
  assert.throws(() => buildSelectionConfig({ catalog, mode: 'multi', ids: ['missing'] }), /不存在/);
});

test('builds all/stable/4k profiles', () => {
  const { index, docs } = buildProfiles({
    publicBase: 'https://hub',
    status: {
      generatedAt: '2026-01-01T00:00:00.000Z',
      buildId: 'abc',
      sources: [
        { id: 'a', name: 'A', status: 'healthy' },
        { id: 'b', name: 'B', status: 'healthy' },
      ],
    },
    leafEntries: [
      { sourceId: 'a', sourceName: 'A', partName: 'A', sites: 10, priority: 10, latencyMs: 100, url: 'https://hub/sources/a.json' },
      { sourceId: 'b', sourceName: 'B', partName: 'B 4K 网盘', sites: 5, priority: 5, latencyMs: 200, url: 'https://hub/sources/b.json' },
    ],
  });
  assert.ok(index.profiles.some((profile) => profile.id === 'all'));
  assert.ok(docs.all.urls.length >= 2);
  assert.ok(docs.stable.urls.length >= 2);
  assert.ok(docs['4k'].urls.some((item) => item.name.includes('4K')));
});
