import { buildSelectionConfig, decodeSelection } from '../../src/lib/profiles.js';
import { mergeParts } from '../../src/lib/merge.js';
import { rewriteConfigCredentials } from '../../src/lib/credentials.js';

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'public, max-age=60, s-maxage=60',
  'access-control-allow-origin': '*',
  'x-content-type-options': 'nosniff',
};

export async function handler(event) {
  try {
    const pathname = new URL(event.rawUrl || `http://local${event.path || '/'}`).pathname;
    const match = /\/p\/([^/]+)\/(tvbox|home)\.json$/.exec(pathname);
    if (!match) return json(404, { error: 'not_found' });

    const selection = decodeSelection(match[1]);
    const kind = match[2];
    if (kind === 'home' && selection.mode !== 'merged') {
      return json(400, { error: 'invalid_selection', message: 'home.json 仅支持 merged 模式' });
    }

    const origin = siteOrigin(event);
    const runtime = await fetchJson(`${origin}/api/runtime.json`);
    const base = origin;
    const [catalog, tvbox] = await Promise.all([
      fetchJson(`${base}/api/catalog.json`),
      fetchJson(`${base}/tvbox.json`),
    ]);

    let doc;
    if (selection.mode === 'merged') {
      doc = await buildMerged({ selection, kind, base, catalog, tvbox, runtime });
    } else {
      doc = buildSelectionConfig({
        catalog,
        mode: selection.mode,
        ids: selection.ids,
        lives: tvbox?.lives,
      });
      if (catalog.buildId) {
        doc.urls = (doc.urls || []).map((item) => ({
          ...item,
          url: `${item.url}${item.url.includes('?') ? '&' : '?'}v=${encodeURIComponent(catalog.buildId)}`,
        }));
      }
    }
    return json(200, doc);
  } catch (error) {
    return json(400, { error: 'invalid_selection', message: error.message });
  }
}

async function buildMerged({ selection, kind, base, catalog, tvbox, runtime }) {
  const wanted = new Set(selection.ids);
  const entries = (catalog.entries || []).filter((entry) => entry.selectable && wanted.has(entry.id));
  if (entries.length !== wanted.size) throw new Error('部分选中的单仓不存在');

  const parts = [];
  for (const entry of entries) {
    const config = await fetchJson(`${base}/${entry.id}`);
    if (!config || !Array.isArray(config.sites)) throw new Error(`单仓不是可合并配置：${entry.name}`);
    parts.push({
      sourceId: entry.sourceId || entry.id,
      sourceName: entry.sourceName || entry.name,
      priority: entry.priority || 0,
      name: entry.name,
      config,
      stale: false,
    });
  }

  const merged = mergeParts(parts, {
    ...(runtime.merge || {}),
    homeSections: { ...(runtime.merge?.homeSections || {}), prioritize: true },
  });
  let doc = merged.config;
  if (runtime.localToken?.enabled) {
    doc = rewriteConfigCredentials(doc, runtime.localToken.url);
  }

  const center = (tvbox?.sites || []).find((site) => site.key === 'hub-config');
  if (center) {
    let jar = center.jar;
    try {
      jar = `${base}${new URL(center.jar).pathname}`;
    } catch {
      // Keep a manually configured jar URL.
    }
    if (!doc.sites.some((site) => site.key === 'hub-config')) {
      const sites = [...doc.sites];
      sites.splice(Math.min(1, sites.length), 0, { ...center, jar });
      doc = { ...doc, sites };
    }
  }

  if (kind === 'home') {
    const sections = Array.isArray(doc.tvboxDesktop?.home?.sections)
      ? doc.tvboxDesktop.home.sections
      : [];
    const keys = new Set(sections.map((section) => section.site));
    const sites = keys.size > 0 ? doc.sites.filter((site) => keys.has(site.key)) : [];
    if (sites.length === 0) throw new Error('合并配置没有可用的主页板块');
    doc = {
      ...doc,
      sites,
      tvboxDesktop: {
        ...(doc.tvboxDesktop || {}),
        home: { ...(doc.tvboxDesktop?.home || {}), sections },
      },
    };
  }

  return {
    ...doc,
    _meta: {
      generator: 'tvbox-hub',
      mode: 'merged',
      scope: kind === 'home' ? 'home' : 'full',
      buildId: catalog.buildId || null,
      sources: parts.length,
      sites: doc.sites.length,
      spiderStrategy: merged.meta?.spiderStrategy || 'compatible',
      excludedBySpider: merged.stats?.excludedBySpider ?? 0,
      duplicatesDropped: merged.stats?.duplicatesDropped ?? 0,
    },
  };
}

function siteOrigin(event) {
  if (process.env.URL) return String(process.env.URL).replace(/\/+$/, '');
  const host = event.headers?.host || event.headers?.Host;
  if (host) return `${host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https'}://${host}`;
  return 'https://aio-source.netlify.app';
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response.json();
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  };
}
