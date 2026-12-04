import { isPlainObject } from './util.js';

const EXCLUDE = /搜索|search|配置|中心|直播|网盘|音乐|音频|工具|设置|推送|弹幕|解说|预告|公告|更新日志/i;
const PREFER = /影视|电影|电视剧|剧集|动漫|综艺|豆瓣|推荐|热播|4K|片|资源/i;

/**
 * TVBox Desktop reads `tvboxDesktop.home.sections` to build the home page.
 * Standard TVBox ignores the field, so adding it is safe for every client.
 *
 * If a source already ships sections, keep only sections whose `site` still
 * exists after normalization; otherwise generate a few "最近更新" sections
 * from content-looking sites.
 */
export function applyHomeSections(config, sourceName, options = {}) {
  const enabled = options.enabled !== false;
  const max = Math.max(1, Math.min(Number(options.max) || 6, 20));
  const existing = config?.tvboxDesktop?.home?.sections;
  const siteKeys = new Set((config?.sites || []).map((site) => site.key));

  if (Array.isArray(existing) && existing.length > 0) {
    const kept = existing.filter(
      (section) => section && typeof section.site === 'string' && siteKeys.has(section.site),
    );
    if (kept.length > 0) {
      config.tvboxDesktop = {
        ...config.tvboxDesktop,
        home: { ...(config.tvboxDesktop.home || {}), sections: kept },
      };
      if (options.prioritize) prioritizeHomeSite(config, kept);
      return { generated: false, sections: kept };
    }
  }

  if (!enabled) return { generated: false, sections: [] };

  const sections = buildHomeSections(config?.sites || [], sourceName, max);
  if (sections.length > 0) {
    config.tvboxDesktop = {
      ...(config.tvboxDesktop || {}),
      home: { ...(config.tvboxDesktop?.home || {}), sections },
    };
    if (options.prioritize) prioritizeHomeSite(config, sections);
  }
  return { generated: sections.length > 0, sections };
}

export function buildHomeSections(sites, sourceName = '聚合', max = 6) {
  if (!Array.isArray(sites) || sites.length === 0) return [];
  const ranked = sites
    .filter((site) => site && site.key && site.name)
    .map((site) => ({ site, score: scoreSite(site) }))
    .filter((item) => item.score > -100)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.site.type === 1) - Number(a.site.type === 1) ||
        compareText(a.site.key, b.site.key),
    );

  const picked = [];
  const seen = new Set();
  for (const { site } of ranked) {
    if (seen.has(site.key)) continue;
    seen.add(site.key);
    picked.push({
      title: `${trimName(sourceName)} · ${trimName(site.name, 18)}`,
      site: site.key,
    });
    if (picked.length >= max) break;
  }
  return picked;
}

/** Android TVBox opens the first site when HOME_API is unset. */
function prioritizeHomeSite(config, sections) {
  const first = sections?.[0]?.site;
  if (!first || !Array.isArray(config.sites)) return;
  const index = config.sites.findIndex((site) => site.key === first);
  if (index > 0) {
    const [site] = config.sites.splice(index, 1);
    config.sites.unshift(site);
  }
}

function compareText(a, b) {
  const left = String(a);
  const right = String(b);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function scoreSite(site) {
  const name = `${site.name || ''} ${site.key || ''}`;
  if (EXCLUDE.test(name)) return -1000;
  let score = 0;
  if (PREFER.test(name)) score += 20;
  if (site.type === 1) score += 8;
  if (site.type === 3 && /^csp_/i.test(site.api || '')) score += 6;
  if (site.type === 3 && /^https?:/i.test(site.api || '')) score += 4;
  if (site.searchable !== 0) score += 2;
  if (site.quickSearch === 0) score += 1;
  const length = String(site.name || '').length;
  if (length > 28) score -= 3;
  return score;
}

function trimName(value, max = 24) {
  const cleaned = String(value ?? '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/\[(js|jar|py|drpy)\]/gi, '')
    .replace(/^(影视|电影|电视剧|动漫|综艺|直播|网盘|搜索|配置|推荐)\s*[·|:：-]?\s*/i, '')
    .replace(/[|｜┃·:：]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

export function isHomeConfig(value) {
  return isPlainObject(value) && isPlainObject(value.home);
}
