import { isHttpUrl, isPlainObject, resolveUrl, shortHash, uniqueStrings } from './util.js';
import { applyHomeSections } from './home.js';

export class ConfigError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'ConfigError';
    if (options.url) this.url = options.url;
    if (options.cause) this.cause = options.cause;
  }
}

const MIN_SITE_TYPE = 0;
const MAX_SITE_TYPE = 4;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * A multi-warehouse (多仓) config lists child configs under `urls`.
 * A config that has both `sites` and `urls` is treated as a single config.
 */
export function isMultiConfig(raw) {
  if (!isPlainObject(raw)) return false;
  const hasUrls = Array.isArray(raw.urls) && raw.urls.length > 0;
  const hasSites = Array.isArray(raw.sites) && raw.sites.length > 0;
  return hasUrls && !hasSites;
}

/**
 * Extract and resolve child config URLs from a multi-warehouse document.
 * Relative child URLs are resolved against the parent config URL.
 */
export function extractUrlEntries(raw, baseUrl) {
  if (!isPlainObject(raw) || !Array.isArray(raw.urls)) return [];
  const entries = [];
  const seen = new Set();

  raw.urls.forEach((item, index) => {
    let url = '';
    let name = '';
    if (typeof item === 'string') {
      url = item;
    } else if (isPlainObject(item)) {
      url = text(item.url) || text(item.api) || text(item.config);
      name = text(item.name);
    }
    if (!url) return;
    const resolved = resolveUrl(baseUrl, url);
    if (!resolved || !isHttpUrl(resolved)) return;
    if (seen.has(resolved)) return;
    seen.add(resolved);
    entries.push({
      name: name || `子源${index + 1}`,
      url: resolved,
    });
  });

  return entries;
}

/**
 * Normalize one single-warehouse config into a predictable shape.
 * Unknown site fields are preserved: TVBox forks rely on them.
 */
export function normalizeSingleConfig(raw, { sourceName = 'source', baseUrl, settings = {} } = {}) {
  const doc = Array.isArray(raw) ? { sites: raw } : raw;
  if (!isPlainObject(doc)) {
    throw new ConfigError('配置根节点必须是 JSON 对象');
  }

  const warnings = [];
  const maxSites = Number(settings.maxSitesPerSource) > 0 ? Number(settings.maxSitesPerSource) : 500;
  const maxParses = Number.isInteger(settings.maxParses) ? settings.maxParses : 40;
  const maxLives = Number.isInteger(settings.maxLives) ? settings.maxLives : 120;

  const rawSites = Array.isArray(doc.sites) ? doc.sites : [];
  const sites = [];
  const siteKeys = new Set();
  let droppedSites = 0;
  let duplicateSites = 0;

  for (let index = 0; index < rawSites.length; index += 1) {
    const site = normalizeSite(rawSites[index], index, baseUrl, warnings);
    if (!site) {
      droppedSites += 1;
      continue;
    }
    if (siteKeys.has(site.key)) {
      duplicateSites += 1;
      continue;
    }
    siteKeys.add(site.key);
    sites.push(site);
    if (sites.length >= maxSites) {
      if (index < rawSites.length - 1) {
        warnings.push(`站点数达到单源上限 ${maxSites}，其余已截断`);
      }
      break;
    }
  }

  if (sites.length === 0) {
    throw new ConfigError('配置中没有任何可用站点（sites 为空或全部无效）');
  }

  const parses = normalizeParses(doc.parses, baseUrl, warnings).slice(0, maxParses);
  const lives = normalizeLives(doc.lives, baseUrl, warnings).slice(0, maxLives);
  const flags = uniqueStrings(Array.isArray(doc.flags) ? doc.flags : []).slice(0, 50);
  const doh = uniqueStrings(Array.isArray(doc.doh) ? doc.doh : []).slice(0, 10);
  const headers = normalizeHeaders(doc.headers);

  const config = {};
  const spider = resolveSpider(doc.spider, baseUrl);
  if (spider) config.spider = spider;

  const wallpaper = resolveAssetUrl(doc.wallpaper, baseUrl);
  if (wallpaper) config.wallpaper = wallpaper;
  const logo = resolveAssetUrl(doc.logo, baseUrl);
  if (logo) config.logo = logo;

  config.sites = sites;
  if (parses.length) config.parses = parses;
  if (lives.length) config.lives = lives;
  if (flags.length) config.flags = flags;
  if (doh.length) config.doh = doh;
  if (headers) config.headers = headers;

  for (const field of ['ads', 'rules']) {
    const value = doc[field];
    if (Array.isArray(value) && value.length > 0) config[field] = value.slice(0, 500);
  }
  for (const field of ['ijk', 'danmaku', 'proxy', 'hosts']) {
    const value = doc[field];
    if (isPlainObject(value) || Array.isArray(value)) config[field] = value;
    else if (typeof value === 'string' && value.trim()) config[field] = value.trim();
  }
  if (isPlainObject(doc.tvboxDesktop)) config.tvboxDesktop = doc.tvboxDesktop;

  const home = applyHomeSections(config, sourceName, settings.homeSections || {});

  return {
    config,
    warnings,
    stats: {
      sites: sites.length,
      droppedSites,
      duplicateSites,
      parses: parses.length,
      lives: lives.length,
      spider: spider || null,
      homeSections: home.sections.length,
    },
  };
}

function normalizeSite(raw, index, baseUrl, warnings) {
  if (!isPlainObject(raw)) {
    warnings.push(`sites[${index}] 不是对象，已忽略`);
    return null;
  }

  let key = text(raw.key);
  let name = text(raw.name);

  const rawApi = text(raw.api);
  let type = Number(raw.type);
  if (!Number.isInteger(type)) {
    type = inferSiteType(rawApi);
    warnings.push(`站点「${name || rawApi}」缺少合法 type，按 ${type} 处理`);
  }
  if (type < MIN_SITE_TYPE || type > MAX_SITE_TYPE) {
    warnings.push(`站点「${name || raw.api}」的 type=${type} 不受支持，已忽略`);
    return null;
  }

  const api = normalizeSiteApi(rawApi, type, baseUrl);
  if (!api) {
    warnings.push(`sites[${index}] 缺少 api，已忽略`);
    return null;
  }
  if (!key) {
    key = `auto_${shortHash(`${name}|${api}|${index}`, 10)}`;
    warnings.push(`站点「${name || api}」缺少 key，已生成 ${key}`);
  }
  if (!name) name = key;

  const out = { key, name, type, api };
  for (const [field, value] of Object.entries(raw)) {
    if (field === 'key' || field === 'name' || field === 'type' || field === 'api') continue;
    if (value === undefined) continue;
    out[field] = field === 'ext' ? resolveExt(value, baseUrl) : value;
  }
  return out;
}

/**
 * TVBox site API conventions:
 *  - `csp_XXX` references a class inside the global spider jar (keep as-is)
 *  - absolute http(s) URL is a remote XML / JS / player endpoint
 *  - relative paths are resolved against the config URL so a merged config
 *    keeps working from a different host
 */
/**
 * `ext` is often a path relative to the config URL (e.g. "./js/drpy.js") or
 * an inline JSON string. Resolve only obvious relative paths, never inline
 * JSON / csp identifiers.
 */
function resolveExt(value, baseUrl) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text || /^https?:\/\//i.test(text)) return value;
  if (text.startsWith('./') || text.startsWith('../') || text.startsWith('/')) {
    return resolveUrl(baseUrl, text) || value;
  }
  return value;
}

function inferSiteType(api) {
  if (!api) return 3;
  if (/^csp_/i.test(api) || /\.js(\?|$)/i.test(api)) return 3;
  if (/\.xml(\?|$)/i.test(api) || /^https?:\/\//i.test(api)) return 1;
  return 3;
}

function normalizeSiteApi(api, type, baseUrl) {
  if (!api) return '';
  if (/^https?:\/\//i.test(api)) return api;
  if (api.startsWith('//')) {
    const resolved = resolveUrl(baseUrl, `https:${api}`);
    return resolved || api;
  }
  if (/^csp_/i.test(api)) return api;
  if (/^[a-z][a-z0-9+.-]*:/i.test(api)) return api;
  if (api.startsWith('./') || api.startsWith('../') || api.startsWith('/')) {
    return resolveUrl(baseUrl, api) || api;
  }
  if (type === 0 || type === 1 || type === 4) {
    return resolveUrl(baseUrl, api) || api;
  }
  return api;
}

function normalizeParses(raw, baseUrl, warnings) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    warnings.push('parses 不是数组，已忽略');
    return [];
  }
  const out = [];
  const seen = new Set();
  raw.forEach((item, index) => {
    if (!isPlainObject(item)) return;
    let url = text(item.url);
    if (!url) return;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
      url = resolveUrl(baseUrl, url) || url;
    }
    let type = Number(item.type);
    if (!Number.isInteger(type)) type = 1;
    const fingerprint = `${type}|${url}`;
    if (seen.has(fingerprint)) return;
    seen.add(fingerprint);
    const parse = { name: text(item.name) || `解析${index + 1}`, type, url };
    if (item.ext !== undefined) parse.ext = item.ext;
    if (item.flag !== undefined) parse.flag = item.flag;
    out.push(parse);
  });
  return out;
}

function normalizeLives(raw, baseUrl, warnings) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    warnings.push('lives 不是数组，已忽略');
    return [];
  }
  const out = [];
  const seen = new Set();
  raw.forEach((item, index) => {
    if (!isPlainObject(item)) return;
    const live = { ...item };
    if (Array.isArray(item.channels)) {
      if (!text(live.name)) live.name = `直播${index + 1}`;
      const fingerprint = `group|${live.name}|${live.group || ''}`;
      if (seen.has(fingerprint)) return;
      seen.add(fingerprint);
      out.push(live);
      return;
    }
    let url = text(item.url);
    if (!url) return;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
      url = resolveUrl(baseUrl, url) || url;
    }
    live.url = url;
    if (!text(live.name)) live.name = `直播${index + 1}`;
    const fingerprint = `url|${url}`;
    if (seen.has(fingerprint)) return;
    seen.add(fingerprint);
    out.push(live);
  });
  return out;
}

function normalizeHeaders(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw).slice(0, 50)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = String(value);
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function resolveAssetUrl(value, baseUrl) {
  const raw = text(value);
  if (!raw) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw;
  return resolveUrl(baseUrl, raw) || raw;
}

/**
 * Resolve a spider value such as `./spider.jar;md5;abc` against the config URL.
 * The `;md5;...` suffix must be preserved verbatim.
 */
export function resolveSpider(spider, baseUrl) {
  const raw = text(spider);
  if (!raw) return undefined;
  const parts = raw.split(';');
  const first = parts[0].trim();
  if (!first) return undefined;
  if (/^https?:\/\//i.test(first)) return raw;
  if (first.startsWith('//')) {
    const resolved = resolveUrl(baseUrl, `https:${first}`);
    return resolved ? [resolved, ...parts.slice(1)].join(';') : raw;
  }
  const looksLikeFile = /^\.{0,2}\//.test(first) || /\.(jar|zip|js)(\?|$)/i.test(first);
  if (looksLikeFile) {
    const resolved = resolveUrl(baseUrl, first);
    if (resolved) return [resolved, ...parts.slice(1)].join(';');
  }
  return raw;
}

/**
 * Identity of the global spider jar. Sites whose `api` is a `csp_*` class can
 * only work with the jar they were written for; this key is used to group them.
 */
export function spiderIdentity(spider) {
  const raw = text(spider);
  if (!raw) return { key: 'none', url: '' };
  const first = raw.split(';')[0].trim();
  if (!first) return { key: 'none', url: '' };
  try {
    const url = new URL(first);
    return { key: `${url.host}${url.pathname}`.toLowerCase(), url: first };
  } catch {
    return { key: first.toLowerCase(), url: first };
  }
}

/**
 * A type-3 site with a non-URL api is a class inside the global spider jar.
 * Such sites break when they are merged under a different jar.
 */
export function isSpiderDependent(site) {
  return site?.type === 3 && !/^https?:\/\//i.test(site.api || '');
}

/** Compact, human readable summary used by `validate` / `check`. */
export function describeConfig(raw) {
  if (isMultiConfig(raw)) {
    return {
      kind: 'multi',
      urls: Array.isArray(raw.urls) ? raw.urls.length : 0,
      sites: 0,
      parses: 0,
      lives: Array.isArray(raw.lives) ? raw.lives.length : 0,
    };
  }
  return {
    kind: 'single',
    urls: 0,
    sites: Array.isArray(raw?.sites) ? raw.sites.length : 0,
    parses: Array.isArray(raw?.parses) ? raw.parses.length : 0,
    lives: Array.isArray(raw?.lives) ? raw.lives.length : 0,
  };
}
