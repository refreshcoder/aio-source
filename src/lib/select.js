import { hashObject } from './util.js';
import { isSpiderDependent } from './normalize.js';
import { applyHomeSections } from './home.js';
import { VERSION } from '../version.js';

/**
 * "single" aggregation mode: no cross-source site merge.
 *
 * `/tvbox.json` is one complete single-warehouse config (its own spider,
 * parses and lives), chosen by priority and size. Every other source stays
 * available through `/multi.json` and the aggregation tree. This avoids the
 * "site exists but its csp_* class is missing from the chosen jar" class of
 * failures entirely.
 */
export function buildSingleAggregate(parts, settings = {}) {
  const ordered = [...parts].sort(compareParts);
  if (ordered.length === 0) throw new Error('buildSingleAggregate: 没有可用的单仓配置');

  const selected = ordered[0];
  const config = cloneConfig(selected.config);
  const home = applyHomeSections(config, selected.sourceName, {
    ...(settings.homeSections || {}),
    prioritize: true,
  });
  const sites = config.sites.length;

  const sourceIds = new Set(ordered.map((part) => part.sourceId));
  const staleSources = new Set(ordered.filter((part) => part.stale).map((part) => part.sourceName || part.sourceId));
  const availableSites = ordered.reduce((sum, part) => sum + (part.config?.sites?.length || 0), 0);

  const groups = buildSpiderGroups(ordered);
  const chosenKey = selected.spiderKey || 'none';

  const meta = {
    generator: 'tvbox-hub',
    version: VERSION,
    schemaVersion: 1,
    mode: 'single',
    spiderStrategy: 'single',
    selected: {
      sourceId: selected.sourceId,
      sourceName: selected.sourceName,
      partName: selected.name,
      url: selected.url || null,
      priority: Number(selected.priority) || 0,
      sites,
      spider: selected.spiderUrl || selected.config.spider || null,
      stale: Boolean(selected.stale),
    },
    spider: {
      strategy: 'single',
      chosen: selected.spiderUrl || selected.config.spider || null,
      group: chosenKey,
    },
    // Keep _meta stable: only the selected config is described here. Full
    // source/tree information lives in status.json and tree.json, so changes
    // to non-selected sources do not churn /tvbox.json or its build id.
    sources: [
      {
        id: selected.sourceId,
        name: selected.sourceName,
        priority: Number(selected.priority) || 0,
        parts: 1,
        sites,
        stale: Boolean(selected.stale),
        spider: selected.spiderUrl || null,
      },
    ],
    home: {
      sections: home.sections,
    },
    stats: {
      mode: 'single',
      sites,
      parses: config.parses?.length || 0,
      lives: config.lives?.length || 0,
      homeSections: home.sections.length,
    },
    contentHash: hashObject(config),
  };

  return {
    config,
    meta,
    selected,
    stats: {
      mode: 'single',
      sites,
      availableSites,
      leaves: ordered.length,
      sources: sourceIds.size,
      parses: config.parses?.length || 0,
      lives: config.lives?.length || 0,
      homeSections: home.sections.length,
      duplicatesDropped: 0,
      excludedBySpider: 0,
      truncated: false,
      staleSources: [...staleSources],
      spiderGroups: groups.length,
      chosenSpider: meta.selected.spider,
    },
    spiderGroups: groups.map((group) => ({
      id: group.key,
      spider: group.spider || null,
      sites: group.sites,
      dependentSites: group.dependentSites,
      chosen: group.key === chosenKey,
      sources: group.sourceIds,
    })),
  };
}

function compareParts(a, b) {
  return (
    (Number(b.priority) || 0) - (Number(a.priority) || 0) ||
    (b.config?.sites?.length || 0) - (a.config?.sites?.length || 0) ||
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
      group = { key, spider: part.config.spider || '', sites: 0, dependentSites: 0, sourceIds: new Set() };
      map.set(key, group);
    }
    group.sites += part.config.sites.length;
    group.dependentSites += part.config.sites.filter(isSpiderDependent).length;
    group.sourceIds.add(part.sourceId);
    if (!group.spider && part.config.spider) group.spider = part.config.spider;
  }
  return [...map.values()]
    .map((group) => ({ ...group, sourceIds: [...group.sourceIds].sort(compareText) }))
    .sort((a, b) => b.sites - a.sites || b.dependentSites - a.dependentSites || compareText(a.key, b.key));
}

function summarizeSources(ordered) {
  const map = new Map();
  for (const part of ordered) {
    let item = map.get(part.sourceId);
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
      map.set(part.sourceId, item);
    }
    item.parts += 1;
    item.sites += part.config.sites.length;
    item.stale = item.stale || Boolean(part.stale);
    if (!item.spider && part.spiderUrl) item.spider = part.spiderUrl;
  }
  return [...map.values()].sort((a, b) => b.priority - a.priority || compareText(a.id, b.id));
}

function cloneConfig(config) {
  return {
    ...config,
    sites: config.sites.map((site) => ({ ...site })),
    ...(config.parses ? { parses: config.parses.map((parse) => ({ ...parse })) } : {}),
    ...(config.lives ? { lives: config.lives.map((live) => ({ ...live })) } : {}),
  };
}

function compareText(a, b) {
  const left = String(a);
  const right = String(b);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
