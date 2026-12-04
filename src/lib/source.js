import path from 'node:path';
import { atomicWrite, isPrivateHostname, mapLimit, nowIso, readJsonSafe, truncate } from './util.js';
import { fetchText } from './fetcher.js';
import { parseLooseJson } from './loose-json.js';
import { decodeConfigBuffer } from './decoder.js';
import {
  ConfigError,
  extractUrlEntries,
  isMultiConfig,
  normalizeSingleConfig,
  spiderIdentity,
} from './normalize.js';
import { errorMessage } from './log.js';

const CACHE_VERSION = 4;

/**
 * Load one logical source with:
 *  - mirror failover (source.urls tried in order)
 *  - conditional GET against the last active mirror
 *  - recursive multi-warehouse (多仓) expansion
 *  - last-known-good cache fallback within `staleTtlHours`
 */
export async function loadSource({ source, state, settings, logger }) {
  const startedAt = Date.now();
  const cachePath = path.join(settings.cacheDir, `${source.id}.json`);
  const cache = await loadUsableCache(cachePath, source);
  const warnings = [];
  const signal = AbortSignal.timeout(settings.sourceTimeoutMs);
  const budget = { children: 0 };
  let lastError = null;

  for (const url of source.urls) {
    try {
      const conditional =
        cache && (state.activeUrl === url || (!state.activeUrl && cache.url === url))
          ? { etag: state.etag || cache.etag, lastModified: state.lastModified || cache.lastModified, etagUrl: url }
          : { etagUrl: url };

      const response = await fetchText(url, {
        timeoutMs: settings.fetchTimeoutMs,
        retries: settings.fetchRetries,
        maxBytes: settings.maxBytes,
        userAgent: settings.userAgent || undefined,
        headers: source.headers,
        signal,
        logger,
        ...conditional,
      });

      if (response.notModified) {
        if (!cache) {
          throw new ConfigError('上游返回 304，但本地缓存不可用');
        }
        await touchCache(cachePath, cache);
        return {
          ok: true,
          stale: false,
          partial: Boolean(cache.partial),
          notModified: true,
          parts: cache.parts,
          tree: cache.tree || treeFromParts(cache.parts, source),
          kind: cache.kind || (cache.parts.length > 1 ? 'multi' : 'single'),
          activeUrl: url,
          etag: response.etag || cache.etag || null,
          lastModified: response.lastModified || cache.lastModified || null,
          latencyMs: Date.now() - startedAt,
          warnings: cache.partial ? ['缓存包含部分历史子仓（上次多仓未完整展开）'] : [],
          error: null,
          cacheAgeMs: 0,
          stats: summarizeParts(cache.parts),
        };
      }

      const decoded = decodeConfigBuffer(response.buffer, response.text, source.configKey);
      const raw = parseLooseJson(decoded);
      const expanded = await expandConfig(raw, {
        source,
        settings,
        logger,
        signal,
        url: response.finalUrl || url,
        depth: 0,
        visited: new Set([url, response.finalUrl || url]),
        nameOverride: source.name,
        budget,
      });

      const freshParts = cacheableParts(expanded.parts);
      // A partial multi-warehouse result must not erase the last complete
      // cache: keep previously successful children so a later outage still
      // serves the full set. The cache is marked partial and reported as
      // degraded on 304, never as healthy.
      const parts = expanded.partial ? mergeWithCachedParts(freshParts, cache?.parts) : freshParts;
      const totalSites = parts.reduce((sum, part) => sum + part.config.sites.length, 0);
      if (totalSites < settings.minSitesPerSource) {
        throw new ConfigError(`有效站点数 ${totalSites} 少于下限 ${settings.minSitesPerSource}`);
      }

      const fetchedAt = nowIso();
      await atomicWrite(
        cachePath,
        JSON.stringify({
          version: CACHE_VERSION,
          sourceId: source.id,
          fetchedAt,
          checkedAt: fetchedAt,
          url,
          kind: expanded.kind,
          partial: Boolean(expanded.partial),
          tree: expanded.tree,
          etag: response.etag || null,
          lastModified: response.lastModified || null,
          parts,
        }),
      );

      if (expanded.partial) {
        const retained = parts.length - freshParts.length;
        warnings.push(
          `多仓子配置部分失败（${expanded.childFailures}/${expanded.totalChildren}），已使用其余子源` +
            (retained > 0 ? `，并保留 ${retained} 个上次成功的子仓` : ''),
        );
      }

      return {
        ok: true,
        stale: false,
        partial: Boolean(expanded.partial),
        notModified: false,
        parts,
        tree: expanded.tree,
        kind: expanded.kind,
        activeUrl: url,
        etag: response.etag || null,
        lastModified: response.lastModified || null,
        latencyMs: Date.now() - startedAt,
        warnings,
        error: null,
        cacheAgeMs: 0,
        stats: summarizeParts(parts),
      };
    } catch (error) {
      lastError = error;
      warnings.push(`${url}：${truncate(errorMessage(error), 180)}`);
      logger.warn('源拉取失败，尝试下一个镜像', {
        source: source.id,
        url,
        error: truncate(errorMessage(error), 300),
      });
    }
  }

  // Every mirror failed: fall back to the last known good copy if it is fresh enough.
  if (cache && Array.isArray(cache.parts) && cache.parts.length > 0) {
    const checkedAt = Date.parse(cache.checkedAt || cache.fetchedAt || '');
    const ageMs = Number.isFinite(checkedAt) ? Date.now() - checkedAt : Number.POSITIVE_INFINITY;
    if (ageMs <= settings.staleTtlHours * 3600_000) {
      return {
        ok: true,
        stale: true,
        partial: Boolean(cache.partial),
        notModified: false,
        parts: cache.parts,
        tree: cache.tree || treeFromParts(cache.parts, source),
        kind: cache.kind || (cache.parts.length > 1 ? 'multi' : 'single'),
        activeUrl: cache.url || state.activeUrl || null,
        etag: cache.etag || state.etag || null,
        lastModified: cache.lastModified || state.lastModified || null,
        latencyMs: Date.now() - startedAt,
        warnings,
        error: truncate(errorMessage(lastError), 300),
        cacheAgeMs: ageMs,
        stats: summarizeParts(cache.parts),
      };
    }
  }

  return {
    ok: false,
    stale: true,
    partial: false,
    notModified: false,
    parts: [],
    tree: null,
    kind: 'unknown',
    activeUrl: null,
    etag: null,
    lastModified: null,
    latencyMs: Date.now() - startedAt,
    warnings,
    error: truncate(errorMessage(lastError), 300),
    cacheAgeMs: cache ? Date.now() - Date.parse(cache.checkedAt || cache.fetchedAt || 0) : null,
    stats: { parts: 0, sites: 0 },
  };
}

/**
 * Expand a parsed config into one or more single-warehouse parts.
 * Multi-warehouse documents are fetched recursively up to `maxNestedDepth`.
 */
async function expandConfig(raw, ctx) {
  const { source, settings, logger, signal, depth, visited, url, budget } = ctx;
  if (signal?.aborted) throw new ConfigError('源处理超时，已取消');

  if (!isMultiConfig(raw)) {
    const normalized = normalizeSingleConfig(raw, {
      sourceName: source.name,
      baseUrl: url,
      settings,
    });
    const spider = spiderIdentity(normalized.config.spider);
    const name = ctx.nameOverride || source.name;
    return {
      kind: 'single',
      partial: false,
      childFailures: 0,
      totalChildren: 1,
      tree: leafTree(name, url, normalized.config, spider.url),
      parts: [
        {
          name,
          url,
          config: normalized.config,
          spiderKey: spider.key,
          spiderUrl: spider.url,
          stats: normalized.stats,
        },
      ],
    };
  }

  if (depth >= settings.maxNestedDepth) {
    throw new ConfigError(`多仓嵌套超过上限 ${settings.maxNestedDepth} 层：${url}`);
  }

  const entries = extractUrlEntries(raw, url);
  if (entries.length === 0) {
    throw new ConfigError(`多仓配置中没有合法的子配置地址：${url}`);
  }

  const limited = entries.slice(0, settings.maxChildrenPerMulti);
  const truncated = entries.length > limited.length;
  if (truncated) {
    logger.warn('多仓子配置数量超过上限，已截断', {
      source: source.id,
      total: entries.length,
      limit: settings.maxChildrenPerMulti,
    });
  }

  const results = await mapLimit(limited, settings.childConcurrency, async (entry) => {
    try {
      if (signal?.aborted) {
        throw new ConfigError('源处理超时，已取消');
      }
      if (budget.children >= settings.maxChildrenPerSource) {
        throw new ConfigError(`子仓总数超过上限 ${settings.maxChildrenPerSource}`);
      }
      budget.children += 1;
      if (!settings.allowPrivateHosts) {
        let hostname = '';
        try {
          hostname = new URL(entry.url).hostname;
        } catch {
          hostname = '';
        }
        if (isPrivateHostname(hostname)) {
          throw new ConfigError(`拒绝内网/保留地址：${entry.url}`);
        }
      }
      if (visited.has(entry.url)) {
        throw new ConfigError(`检测到循环引用：${entry.url}`);
      }

      const response = await fetchText(entry.url, {
        timeoutMs: settings.fetchTimeoutMs,
        retries: settings.fetchRetries,
        maxBytes: settings.maxBytes,
        userAgent: settings.userAgent || undefined,
        headers: source.headers,
        signal,
        logger,
        blockPrivateHosts: !settings.allowPrivateHosts,
      });
      const childRaw = parseLooseJson(
        decodeConfigBuffer(response.buffer, response.text, source.configKey),
      );
      const child = await expandConfig(childRaw, {
        ...ctx,
        url: response.finalUrl || entry.url,
        depth: depth + 1,
        visited: new Set([...visited, entry.url, response.finalUrl || entry.url]),
        nameOverride: entry.name,
      });
      return { ok: true, child, entry };
    } catch (error) {
      logger.warn('子配置加载失败', {
        source: source.id,
        url: entry.url,
        error: truncate(errorMessage(error), 300),
      });
      return { ok: false, entry, error: errorMessage(error) };
    }
  });

  const parts = [];
  const children = [];
  let childFailures = 0;
  for (const result of results) {
    if (!result.ok) {
      childFailures += 1;
      children.push({
        name: result.entry.name,
        url: result.entry.url,
        kind: 'error',
        sites: 0,
        error: truncate(result.error, 200),
      });
      continue;
    }
    children.push({ ...result.child.tree, name: result.entry.name });
    for (const part of result.child.parts) {
      if (result.child.kind === 'single') {
        parts.push({ ...part, name: result.entry.name || part.name });
      } else {
        parts.push({ ...part, name: `${result.entry.name}·${part.name}` });
      }
    }
  }

  if (parts.length === 0) {
    throw new ConfigError(
      `多仓的 ${entries.length} 个子配置全部加载失败：${results
        .filter((result) => !result.ok)
        .slice(0, 3)
        .map((result) => result.error)
        .join('；')}`,
    );
  }

  const sites = parts.reduce((sum, part) => sum + (part.config?.sites?.length || 0), 0);
  return {
    kind: 'multi',
    partial: childFailures > 0 || truncated,
    childFailures,
    totalChildren: entries.length,
    tree: {
      name: ctx.nameOverride || source.name,
      url,
      kind: 'multi',
      sites,
      partial: childFailures > 0 || truncated,
      childFailures,
      totalChildren: entries.length,
      children,
    },
    parts,
  };
}

function leafTree(name, url, config, spider) {
  return {
    name,
    url,
    kind: 'single',
    sites: config.sites.length,
    spider: spider || '',
    parses: config.parses?.length || 0,
    lives: config.lives?.length || 0,
    sample: config.sites.slice(0, 8).map((site) => ({ key: site.key, name: site.name, type: site.type })),
  };
}

function treeFromParts(parts, source) {
  if (!Array.isArray(parts) || parts.length === 0) return null;
  if (parts.length === 1) {
    return leafTree(parts[0].name || source.name, parts[0].url, parts[0].config, parts[0].spiderUrl);
  }
  return {
    name: source.name,
    kind: 'multi',
    sites: parts.reduce((sum, part) => sum + (part.config?.sites?.length || 0), 0),
    children: parts.map((part) =>
      leafTree(part.name || source.name, part.url, part.config, part.spiderUrl),
    ),
  };
}

function cacheableParts(parts) {
  return parts.map((part) => ({
    name: part.name,
    url: part.url,
    config: part.config,
    spiderKey: part.spiderKey,
    spiderUrl: part.spiderUrl,
  }));
}

function summarizeParts(parts) {
  return {
    parts: parts.length,
    sites: parts.reduce((sum, part) => sum + (part.config?.sites?.length || 0), 0),
  };
}

function isUsableCache(cache, source) {
  if (!cache || cache.version !== CACHE_VERSION || cache.sourceId !== source.id) return false;
  if (!Array.isArray(cache.parts) || cache.parts.length === 0) return false;
  return cache.parts.every(
    (part) => part && part.config && Array.isArray(part.config.sites) && part.config.sites.length > 0,
  );
}

async function loadUsableCache(cachePath, source) {
  const cache = await readJsonSafe(cachePath, null);
  return isUsableCache(cache, source) ? cache : null;
}

function mergeWithCachedParts(current, cached) {
  if (!Array.isArray(cached) || cached.length === 0) return current;
  const seen = new Set(current.map((part) => part.url).filter(Boolean));
  const out = [...current];
  for (const part of cached) {
    if (!part?.config?.sites?.length) continue;
    const key = part.url || part.name;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(part);
  }
  return out;
}

async function touchCache(cachePath, cache) {
  const updated = { ...cache, checkedAt: nowIso() };
  await atomicWrite(cachePath, JSON.stringify(updated));
  cache.checkedAt = updated.checkedAt;
}

/** Read the last-known-good cache if it is still within the stale TTL. */
export async function readSourceCache(settings, source) {
  const cache = await readJsonSafe(path.join(settings.cacheDir, `${source.id}.json`), null);
  if (!isUsableCache(cache, source)) return null;
  const checkedAt = Date.parse(cache.checkedAt || cache.fetchedAt || '');
  if (!Number.isFinite(checkedAt)) return null;
  if (Date.now() - checkedAt > settings.staleTtlHours * 3600_000) return null;
  return cache;
}
