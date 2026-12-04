import { hashObject, uniqueStrings } from './util.js';
import { isSpiderDependent } from './normalize.js';
import { VERSION } from '../version.js';
import { applyHomeSections } from './home.js';

const GLOBAL_SINGLE_FIELDS = ['wallpaper', 'logo', 'ads', 'rules', 'ijk', 'danmaku', 'proxy', 'hosts'];

/**
 * Merge normalized parts from many sources into one TVBox config.
 *
 * Two properties matter for long-term stability:
 *  - deterministic output (same inputs -> byte-identical config -> stable ETag)
 *  - spider-aware merging: `csp_*` sites only work with the jar they were
 *    written for, so by default we keep spider-independent sites from every
 *    source but only the winning jar's `csp_*` sites.
 */
export function mergeParts(parts, settings = {}) {
  const strategy = settings.spiderStrategy === 'all' ? 'all' : 'compatible';
  const maxSites = Number(settings.maxSites) > 0 ? Number(settings.maxSites) : 800;
  const maxParses = Number.isInteger(settings.maxParses) ? settings.maxParses : 40;
  const maxLives = Number.isInteger(settings.maxLives) ? settings.maxLives : 120;

  const ordered = [...parts].sort(compareParts);
  if (ordered.length === 0) {
    throw new Error('mergeParts: 没有可合并的源');
  }

  const groups = buildSpiderGroups(ordered);
  const primary = groups[0];
  const chosenSpider = primary?.spider || ordered.find((part) => part.config.spider)?.config.spider || '';

  const sites = [];
  const siteKeys = new Set();
  const siteFingerprints = new Set();
  const stats = {
    sites: 0,
    parses: 0,
    lives: 0,
    duplicatesDropped: 0,
    duplicateKeys: 0,
    duplicateFingerprints: 0,
    excludedBySpider: 0,
    truncated: false,
    sources: new Set(),
    staleSources: new Set(),
  };

  outer: for (const part of ordered) {
    stats.sources.add(part.sourceId);
    if (part.stale) stats.staleSources.add(part.sourceName || part.sourceId);

    for (const site of part.config.sites) {
      if (!isCompatible(part, site, primary, strategy)) {
        stats.excludedBySpider += 1;
        continue;
      }
      if (siteKeys.has(site.key)) {
        stats.duplicatesDropped += 1;
        stats.duplicateKeys += 1;
        continue;
      }
      const fingerprint = siteFingerprint(site);
      if (fingerprint && siteFingerprints.has(fingerprint)) {
        stats.duplicatesDropped += 1;
        stats.duplicateFingerprints += 1;
        continue;
      }
      siteKeys.add(site.key);
      if (fingerprint) siteFingerprints.add(fingerprint);
      sites.push(site);
      if (sites.length >= maxSites) {
        stats.truncated = true;
        break outer;
      }
    }
  }

  if (sites.length === 0) {
    throw new Error('合并后没有可用站点（检查 spiderStrategy 与各源内容）');
  }

  const parses = mergeParses(ordered, maxParses);
  const lives = mergeLives(ordered, maxLives);
  const flags = uniqueStrings(ordered.flatMap((part) => part.config.flags || [])).slice(0, 50);
  const doh = uniqueStrings(ordered.flatMap((part) => part.config.doh || [])).slice(0, 10);
  const headers = mergeHeaders(ordered);

  const config = {};
  if (chosenSpider) config.spider = chosenSpider;
  for (const field of GLOBAL_SINGLE_FIELDS) {
    const value = pickGlobal(ordered, field);
    if (value !== undefined) config[field] = value;
  }

  config.sites = sites;
  if (parses.length) config.parses = parses;
  if (lives.length) config.lives = lives;
  if (flags.length) config.flags = flags;
  if (doh.length) config.doh = doh;
  if (headers) config.headers = headers;

  const home = applyHomeSections(config, '聚合', settings.homeSections || {});

  stats.sites = sites.length;
  stats.parses = parses.length;
  stats.lives = lives.length;
  stats.sourceCount = stats.sources.size;

  const meta = {
    generator: 'tvbox-hub',
    version: VERSION,
    schemaVersion: 1,
    spiderStrategy: strategy,
    spider: {
      chosen: chosenSpider || null,
      group: primary?.key || 'none',
      groups: groups.map((group) => ({
        id: group.key,
        spider: group.spider || null,
        sites: group.sites,
        dependentSites: group.dependentSites,
        chosen: group.key === primary?.key,
        sources: group.parts.map((part) => part.sourceId),
      })),
    },
    sources: summarizeSources(ordered),
    home: { sections: home.sections },
    stats: {
      sites: sites.length,
      parses: parses.length,
      lives: lives.length,
      homeSections: home.sections.length,
      sources: stats.sources.size,
      duplicatesDropped: stats.duplicatesDropped,
      duplicateKeys: stats.duplicateKeys,
      duplicateFingerprints: stats.duplicateFingerprints,
      excludedBySpider: stats.excludedBySpider,
      truncated: stats.truncated,
      staleSources: [...stats.staleSources],
    },
    contentHash: null,
  };

  meta.contentHash = hashObject(config);

  return {
    config,
    meta,
    stats: {
      sites: sites.length,
      parses: parses.length,
      lives: lives.length,
      homeSections: home.sections.length,
      sources: stats.sources.size,
      duplicatesDropped: stats.duplicatesDropped,
      duplicateKeys: stats.duplicateKeys,
      duplicateFingerprints: stats.duplicateFingerprints,
      excludedBySpider: stats.excludedBySpider,
      truncated: stats.truncated,
      staleSources: [...stats.staleSources],
      spiderGroups: groups.length,
      chosenSpider: chosenSpider || null,
    },
    spiderGroups: groups.map((group) => ({
      id: group.key,
      spider: group.spider || null,
      sites: group.sites,
      dependentSites: group.dependentSites,
      chosen: group.key === primary?.key,
    })),
  };
}

function compareParts(a, b) {
  return (
    (Number(b.priority) || 0) - (Number(a.priority) || 0) ||
    compareText(a.sourceId, b.sourceId) ||
    compareText(a.name || '', b.name || '')
  );
}

function buildSpiderGroups(ordered) {
  const map = new Map();
  for (const part of ordered) {
    const key = part.spiderKey || 'none';
    let group = map.get(key);
    if (!group) {
      group = { key, spider: part.config.spider || '', parts: [], sites: 0, dependentSites: 0, prioritySum: 0 };
      map.set(key, group);
    }
    group.parts.push(part);
    group.sites += part.config.sites.length;
    group.prioritySum += Number(part.priority) || 0;
    group.dependentSites += part.config.sites.filter(isSpiderDependent).length;
    if (!group.spider && part.config.spider) group.spider = part.config.spider;
  }

  return [...map.values()].sort(
    (a, b) =>
      b.dependentSites - a.dependentSites ||
      b.sites - a.sites ||
      b.prioritySum - a.prioritySum ||
      compareText(a.key, b.key),
  );
}

function isCompatible(part, site, primary, strategy) {
  if (strategy === 'all') return true;
  if (!isSpiderDependent(site)) return true;
  return (part.spiderKey || 'none') === primary?.key;
}

function siteFingerprint(site) {
  const name = String(site.name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  const api = String(site.api || '')
    .trim()
    .toLowerCase();
  if (!name || !api) return '';
  let ext = '';
  if (typeof site.ext === 'string') ext = site.ext.slice(0, 200);
  else if (site.ext && typeof site.ext === 'object') {
    try {
      ext = JSON.stringify(site.ext).slice(0, 200);
    } catch {
      ext = '';
    }
  }
  return `${name}|${api}|${ext}`;
}

function mergeParses(ordered, limit) {
  if (limit <= 0) return [];
  const out = [];
  const seen = new Set();
  for (const part of ordered) {
    for (const parse of part.config.parses || []) {
      const fingerprint = `${parse.type}|${parse.url}`;
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      out.push(parse);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function mergeLives(ordered, limit) {
  if (limit <= 0) return [];
  const out = [];
  const seen = new Set();
  for (const part of ordered) {
    for (const live of part.config.lives || []) {
      const fingerprint = live.url ? `url|${live.url}` : `group|${live.group || ''}|${live.name || ''}`;
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      out.push(live);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

function mergeHeaders(ordered) {
  const merged = {};
  for (const part of ordered) {
    const headers = part.config.headers;
    if (!headers) continue;
    for (const [key, value] of Object.entries(headers)) {
      if (!Object.hasOwn(merged, key)) merged[key] = value;
    }
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

function pickGlobal(ordered, field) {
  for (const part of ordered) {
    const value = part.config[field];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function summarizeSources(ordered) {
  const bySource = new Map();
  for (const part of ordered) {
    let item = bySource.get(part.sourceId);
    if (!item) {
      item = {
        id: part.sourceId,
        name: part.sourceName || part.sourceId,
        priority: Number(part.priority) || 0,
        parts: 0,
        sites: 0,
        stale: false,
        spider: part.spiderUrl || null,
      };
      bySource.set(part.sourceId, item);
    }
    item.parts += 1;
    item.sites += part.config.sites.length;
    item.stale = item.stale || Boolean(part.stale);
    if (!item.spider && part.spiderUrl) item.spider = part.spiderUrl;
  }
  return [...bySource.values()].sort((a, b) => b.priority - a.priority || compareText(a.id, b.id));
}

/** Locale-independent string comparison so output hashes are stable everywhere. */
function compareText(a, b) {
  const left = String(a);
  const right = String(b);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
