/**
 * Stateless profile/console helpers.
 *
 * A profile is just a TVBox multi-warehouse document (`{ urls: [...] }`).
 * Custom selections are encoded into the URL path, so the console needs no
 * database and a selection can be bookmarked/QR-coded.
 */
export const PROFILE_VERSION = 1;
const TOKEN_RE = /^[A-Za-z0-9_-]{1,8192}$/;

export function buildProfiles({ publicBase, leafEntries, status }) {
  const current = { name: '当前单仓（推荐）', url: `${publicBase}/tvbox.json` };
  const leaves = (leafEntries || []).map((leaf) => ({
    ...leaf,
    path: pathOfUrl(leaf.url) || '',
    name:
      leaf.partName && leaf.partName !== leaf.sourceName
        ? `${leaf.sourceName} · ${leaf.partName}`
        : leaf.sourceName,
  }));
  const healthy = new Set((status?.sources || []).filter((s) => s.healthy !== false && s.status === 'healthy').map((s) => s.id));
  const byPriority = [...leaves].sort(
    (a, b) => (b.priority || 0) - (a.priority || 0) || (b.sites || 0) - (a.sites || 0),
  );
  const healthyLeaves = byPriority.filter((leaf) => healthy.has(leaf.sourceId));
  const top = (list, count) => [current, ...list.slice(0, count)];
  const matches = (pattern) =>
    leaves.filter((leaf) =>
      pattern.test(`${leaf.name} ${leaf.sourceName} ${(leaf.tags || []).join(' ')} ${leaf.note || ''}`),
    );

  const definitions = [
    {
      id: 'all',
      name: '全源多仓',
      description: '全部单仓叶子，适合逐仓切换',
      urls: [current, ...byPriority],
    },
    {
      id: 'stable',
      name: '稳定推荐',
      description: '当前单仓 + 健康源中优先级最高的 8 个',
      urls: top(healthyLeaves, 8),
    },
    {
      id: '4k',
      name: '4K / 网盘',
      description: '名称包含 4K、网盘、云盘的源',
      urls: top(matches(/4K|4k|网盘|云盘|盘/), 20),
    },
    {
      id: 'cloud',
      name: '网盘优先',
      description: '名称包含 网盘、云盘、盘 的源',
      urls: top(matches(/网盘|云盘|盘/), 20),
    },
    {
      id: 'fast',
      name: '低延迟',
      description: '健康源中最近一次响应最快的 10 个',
      urls: top(
        byPriority
          .filter((leaf) => healthy.has(leaf.sourceId) && Number.isFinite(leaf.latencyMs))
          .sort((a, b) => a.latencyMs - b.latencyMs),
        10,
      ),
    },
  ];

  const docs = {};
  for (const definition of definitions) {
    docs[definition.id] = { urls: dedupeUrls(definition.urls) };
  }
  const index = {
    schemaVersion: PROFILE_VERSION,
    generatedAt: status?.generatedAt || null,
    buildId: status?.buildId || null,
    profiles: definitions.map((definition) => ({
      id: definition.id,
      name: definition.name,
      description: definition.description,
      url: `${publicBase}/profiles/${definition.id}.json`,
      count: docs[definition.id].urls.length,
    })),
  };
  return { index, docs };
}

export function buildCatalog({ multi, status, profiles, tree, base }) {
  const statusById = new Map((status?.sources || []).map((row) => [row.id, row]));
  const urls = Array.isArray(multi?.urls) && multi.urls.length > 0
    ? multi.urls
    : [{ name: '当前单仓（推荐）', url: `${base}/tvbox.json` }];
  const entries = [];
  const seen = new Set();

  for (const item of urls) {
    const path = pathOfUrl(item.url);
    if (!path) continue;
    const id = path.replace(/^\/+/, '');
    if (seen.has(id)) continue;
    seen.add(id);
    const sourceId = sourceIdFromPath(path);
    const meta = sourceId ? statusById.get(sourceId) : null;
    const recommended = path === '/tvbox.json';
    entries.push({
      id,
      name: item.name || id,
      path,
      url: `${base}${path}`,
      sourceId: sourceId || null,
      sourceName: meta?.name || sourceId || '聚合',
      status: meta?.status || (recommended ? 'recommended' : 'unknown'),
      sites: meta?.sites ?? null,
      priority: meta?.priority || 0,
      latencyMs: meta?.latencyMs ?? null,
      error: meta?.error || null,
      recommended,
      selectable: !recommended,
    });
  }

  const groups = [];
  const groupById = new Map();
  for (const entry of entries) {
    if (!entry.sourceId) continue;
    if (!groupById.has(entry.sourceId)) {
      const meta = statusById.get(entry.sourceId);
      const group = {
        id: entry.sourceId,
        name: meta?.name || entry.sourceName,
        status: meta?.status || 'unknown',
        sites: meta?.sites ?? 0,
        priority: meta?.priority || 0,
        latencyMs: meta?.latencyMs ?? null,
        error: meta?.error || null,
        leaves: [],
      };
      groupById.set(entry.sourceId, group);
      groups.push(group);
    }
    groupById.get(entry.sourceId).leaves.push(entry.id);
  }

  return {
    buildId: status?.buildId || null,
    generatedAt: status?.generatedAt || null,
    checkedAt: status?.checkedAt || null,
    mode: status?.totals?.mode || null,
    totals: status?.totals || {},
    selected: status?.selected || null,
    entries,
    sources: groups,
    profiles: (profiles?.profiles || []).map((profile) => ({
      ...profile,
      url: `${base}/profiles/${profile.id}.json`,
    })),
    tree: tree
      ? { totals: tree.totals, selected: tree.selected, sources: tree.sources?.length || 0 }
      : null,
  };
}

export function buildSelectionConfig({ catalog, mode, ids, lives }) {
  const selectable = (catalog?.entries || []).filter((entry) => entry.selectable);
  let chosen;
  if (mode === 'all') {
    chosen = selectable;
  } else if (mode === 'single') {
    if (!Array.isArray(ids) || ids.length !== 1) {
      throw new Error('single 模式需要且只能选择一个单仓');
    }
    chosen = selectable.filter((entry) => ids.includes(entry.id));
    if (chosen.length !== 1) throw new Error('选中的单仓不存在');
  } else if (mode === 'multi') {
    if (!Array.isArray(ids) || ids.length === 0) throw new Error('multi 模式至少选择一个单仓');
    const wanted = new Set(ids);
    chosen = selectable.filter((entry) => wanted.has(entry.id));
    if (chosen.length !== wanted.size) throw new Error('部分选中的单仓不存在');
  } else {
    throw new Error('未知模式');
  }

  const urls = chosen.map((entry) => ({ name: entry.name, url: entry.url }));
  if (urls.length === 0) throw new Error('没有可用的单仓');
  const doc = { urls };
  if (Array.isArray(lives) && lives.length > 0) doc.lives = lives;
  return doc;
}

export function encodeSelection({ mode = 'multi', ids = [] } = {}) {
  if (!['multi', 'merged', 'single', 'all'].includes(mode)) throw new Error('未知模式');
  if (mode !== 'all' && (!Array.isArray(ids) || ids.length === 0)) throw new Error('至少选择一个单仓');
  const payload = {
    v: PROFILE_VERSION,
    m: mode,
    s: mode === 'all' ? [] : [...new Set(ids)].slice(0, 64),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeSelection(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new Error('无效的选择令牌');
  let payload;
  try {
    payload = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    throw new Error('选择令牌不是合法 JSON');
  }
  if (!payload || payload.v !== PROFILE_VERSION) throw new Error('选择令牌版本不支持');
  const mode = payload.m;
  if (!['multi', 'merged', 'single', 'all'].includes(mode)) throw new Error('选择令牌模式不支持');
  const ids = Array.isArray(payload.s) ? payload.s : [];
  if (ids.length > 64 || ids.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 300)) {
    throw new Error('选择令牌内容不合法');
  }
  if (mode !== 'all' && ids.length === 0) throw new Error('选择令牌没有选择任何单仓');
  if (mode === 'single' && ids.length !== 1) throw new Error('single 令牌只能包含一个单仓');
  return { mode, ids };
}

export function pathOfUrl(value) {
  try {
    return new URL(String(value)).pathname;
  } catch {
    return null;
  }
}

export function sourceIdFromPath(path) {
  const match = /^\/sources\/([^/]+)(?:\/[^/]+)?\.json$/.exec(String(path));
  return match ? decodeURIComponent(match[1]) : null;
}

function dedupeUrls(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || !item.url || seen.has(item.url)) continue;
    seen.add(item.url);
    out.push({ name: item.name || item.url, url: item.url });
  }
  return out;
}
