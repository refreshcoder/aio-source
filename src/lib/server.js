import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { atomicWrite, ensureDir, nowIso, readFileIfExists, readJsonSafe, sha256 } from './util.js';
import { VERSION } from '../version.js';
import { setStatusGauges } from './metrics.js';
import { credentialPath, rewriteConfigCredentials } from './credentials.js';
import { mergeParts } from './merge.js';
import { buildCatalog, buildSelectionConfig, decodeSelection } from './profiles.js';
import { loadSource } from './source.js';
import { getSourceState, loadState } from './state.js';

const JSON_TYPE = 'application/json; charset=utf-8';
const DASHBOARD_PATH = new URL('../web/dashboard.html', import.meta.url);
const TREE_PATH = new URL('../web/tree.html', import.meta.url);
const CONSOLE_PATH = new URL('../web/console.html', import.meta.url);
const CONFIG_PATH = new URL('../web/config.html', import.meta.url);

/**
 * HTTP surface:
 *   /tvbox.json          merged config (stable permalink)
 *   /multi.json          multi-warehouse index, generated per request host
 *   /sources/<id>.json   per-source config (multi sources expose children)
 *   /status.json         machine readable source status
 *   /healthz /readyz     probes
 *   /metrics             Prometheus text format
 *   /api/status /api/sources /api/version
 *   POST /api/refresh    force a rebuild (Bearer token)
 */
export function createHubServer({ config, aggregator, logger, metrics }) {
  const distDir = config.distDir;
  let dashboardCache = { mtimeMs: 0, html: '' };
  let treeCache = { mtimeMs: 0, html: '' };
  let consoleCache = { mtimeMs: 0, html: '' };
  let configCache = { mtimeMs: 0, html: '' };
  const probeCache = new Map();
  const probeInFlight = new Set();
  const mergedCache = new Map();

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      logger.error('HTTP 请求处理失败', { url: req.url, error: error.message });
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
      else res.end();
    });
  });
  // Public endpoints should not be a slowloris target.
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;

  async function handle(req, res) {
    const method = req.method || 'GET';
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,HEAD,POST,OPTIONS',
        'access-control-allow-headers': 'authorization,content-type,if-none-match',
        'access-control-max-age': '86400',
      });
      res.end();
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname);
    } catch {
      sendJson(res, 400, { error: 'bad_path' });
      return;
    }
    if (pathname.includes('\0')) {
      sendJson(res, 400, { error: 'bad_path' });
      return;
    }

    if (pathname === '/') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveHtmlPage(req, res, DASHBOARD_PATH, 'dashboardCache');
    }

    if (pathname === '/tree') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveHtmlPage(req, res, TREE_PATH, 'treeCache');
    }

    if (pathname === '/console') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveHtmlPage(req, res, CONSOLE_PATH, 'consoleCache');
    }

    const configMatch = /^\/config\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (configMatch) {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      if (!credentialsConfigured() || configMatch[1] !== config.settings.credentials.token) {
        return sendJson(res, 404, { error: 'not_found' });
      }
      return serveHtmlPage(req, res, CONFIG_PATH, 'configCache', {
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex, nofollow',
        'referrer-policy': 'no-referrer',
      });
    }

    if (pathname === '/api/credentials') {
      if (method !== 'GET' && method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' });
      return credentialsApi(req, res);
    }

    if (pathname === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return healthz(req, res);
    }

    if (pathname === '/readyz') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return readyz(req, res);
    }

    if (pathname === '/metrics') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveMetrics(req, res);
    }

    if (pathname === '/api/status') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      const status = await readStatus();
      return sendJson(res, 200, { ...status, ageSeconds: statusAgeSeconds(status) }, { 'cache-control': 'no-store' });
    }

    if (pathname === '/api/tree' || pathname === '/tree.json') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      const tree = await readJsonSafe(path.join(distDir, 'tree.json'), null);
      if (!tree) return sendJson(res, 503, { error: 'not_ready', hint: '首次聚合尚未完成' }, { 'cache-control': 'no-store' });
      return sendJson(res, 200, tree, { 'cache-control': 'no-store' });
    }

    if (config.settings.credentials?.enabled && pathname === credentialPath(config.settings)) {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveCredentials(req, res);
    }

    if (pathname === '/api/home') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      const home = await readJsonSafe(path.join(distDir, 'home.json'), null);
      if (!home) return sendJson(res, 503, { error: 'not_ready' });
      return sendJson(res, 200, home, { 'cache-control': 'no-store' });
    }

    if (pathname === '/api/catalog') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      const catalog = await loadCatalog(req);
      return sendJson(res, 200, catalog, { 'cache-control': 'no-store' });
    }

    if (pathname === '/api/probe') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return probeSource(req, res);
    }

    const profileMatch = /^\/profiles\/([a-z0-9-]+)\.json$/.exec(pathname);
    if (profileMatch) {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveProfile(req, res, profileMatch[1]);
    }

    const selectionMatch = /^\/p\/([^/]+)\/(tvbox|home)\.json$/.exec(pathname);
    if (selectionMatch) {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveSelection(req, res, selectionMatch[1], selectionMatch[2]);
    }

    if (pathname === '/api/sources') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      const status = await readStatus();
      return sendJson(res, 200, { checkedAt: status.checkedAt || null, sources: status.sources || [] }, { 'cache-control': 'no-store' });
    }

    if (pathname === '/api/version') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return sendJson(res, 200, {
        version: VERSION,
        node: process.version,
        uptimeSeconds: Math.round(process.uptime()),
        now: nowIso(),
      });
    }

    if (pathname === '/api/refresh') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' });
      return refresh(req, res);
    }

    if (pathname === '/multi.json') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveMulti(req, res);
    }

    if (
      config.settings.configCenter?.enabled &&
      !config.settings.publicBaseUrl &&
      (pathname === '/tvbox.json' || /^\/sources\/.+\.json$/.test(pathname))
    ) {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
      return serveHostRewrittenConfig(req, res, pathname);
    }

    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    return serveStatic(req, res, pathname);
  }

  function credentialsConfigured() {
    return Boolean(
      config.settings.credentials?.enabled &&
        String(config.settings.credentials.token || '').trim(),
    );
  }

  async function credentialsApi(req, res) {
    if (!credentialsConfigured()) return sendJson(res, 404, { error: 'not_found' });
    const token = String(
      req.method === 'GET'
        ? new URL(req.url || '/', 'http://localhost').searchParams.get('token') || ''
        : '',
    );
    let body = null;
    if (req.method === 'POST') {
      try {
        body = await readJsonBody(req, 256 * 1024);
      } catch (error) {
        return sendJson(res, 400, { error: 'invalid_body', message: error.message });
      }
    }
    const provided = req.method === 'GET' ? token : String(body?.token || '');
    if (provided !== config.settings.credentials.token) {
      return sendJson(res, 404, { error: 'not_found' });
    }

    const file = path.resolve(config.root, config.settings.credentials.file);
    if (req.method === 'GET') {
      const text = await readFileIfExists(file);
      if (text === null) return sendJson(res, 200, { credentials: {} }, { 'cache-control': 'no-store' });
      try {
        const credentials = JSON.parse(text);
        return sendJson(res, 200, { credentials }, { 'cache-control': 'no-store' });
      } catch {
        return sendJson(res, 500, { error: 'credentials_invalid_json' }, { 'cache-control': 'no-store' });
      }
    }

    const credentials = body?.credentials;
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
      return sendJson(res, 400, { error: 'invalid_credentials', message: 'credentials 必须是 JSON 对象' });
    }
    const text = `${JSON.stringify(credentials, null, 2)}
`;
    if (Buffer.byteLength(text) > 256 * 1024) {
      return sendJson(res, 413, { error: 'too_large' });
    }
    await ensureDir(path.dirname(file));
    await atomicWrite(file, text, { mode: 0o600 });
    return sendJson(res, 200, { ok: true, bytes: Buffer.byteLength(text) }, { 'cache-control': 'no-store' });
  }

  async function readJsonBody(req, limit) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new Error('请求体过大');
      chunks.push(chunk);
    }
    if (chunks.length === 0) throw new Error('请求体为空');
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Error('不是合法 JSON');
    }
  }

  async function serveHtmlPage(req, res, fileUrl, cacheName, extraHeaders = {}) {
    try {
      const stat = await fs.stat(fileUrl);
      const cache = cacheName === 'treeCache' ? treeCache : cacheName === 'consoleCache' ? consoleCache : cacheName === 'configCache' ? configCache : dashboardCache;
      if (cache.mtimeMs !== stat.mtimeMs) {
        const next = { mtimeMs: stat.mtimeMs, html: await fs.readFile(fileUrl, 'utf8') };
        if (cacheName === 'treeCache') treeCache = next;
        else if (cacheName === 'consoleCache') consoleCache = next;
        else if (cacheName === 'configCache') configCache = next;
        else dashboardCache = next;
      }
      const html = cacheName === 'treeCache' ? treeCache.html : cacheName === 'consoleCache' ? consoleCache.html : cacheName === 'configCache' ? configCache.html : dashboardCache.html;
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        ...extraHeaders,
      });
      if (req.method === 'HEAD') res.end();
      else res.end(html);
    } catch {
      sendJson(res, 500, { error: 'page_missing' });
    }
  }

  async function healthz(req, res) {
    const status = await readStatus();
    const age = statusAgeSeconds(status);
    const maxAgeSeconds = Math.max(config.settings.refreshIntervalMinutes * 3, 45) * 60;
    const ok = Boolean(status.ok) && Number(status.totals?.sites || 0) > 0 && age !== null && age < maxAgeSeconds;
    sendJson(
      res,
      ok ? 200 : 503,
      {
        ok,
        state: ok ? 'healthy' : status.ok ? 'stale' : 'unavailable',
        buildId: status.buildId || null,
        checkedAt: status.checkedAt || null,
        ageSeconds: age,
        maxAgeSeconds,
        sites: status.totals?.sites || 0,
        sources: {
          total: status.totals?.sources || 0,
          healthy: status.totals?.healthy || 0,
          degraded: status.totals?.degraded || 0,
          failed: status.totals?.failed || 0,
        },
      },
      { 'cache-control': 'no-store' },
    );
  }

  async function readyz(req, res) {
    const tvbox = path.join(distDir, 'tvbox.json');
    const ready = await fs
      .stat(tvbox)
      .then(() => true)
      .catch(() => false);
    sendJson(res, ready ? 200 : 503, { ready }, { 'cache-control': 'no-store' });
  }

  async function serveCredentials(req, res) {
    const file = path.resolve(config.root, config.settings.credentials.file);
    const text = await readFileIfExists(file);
    if (!text) {
      sendJson(res, 404, { error: 'credentials_not_found' }, { 'cache-control': 'no-store' });
      return;
    }
    try {
      JSON.parse(text);
    } catch {
      sendJson(res, 500, { error: 'credentials_invalid_json' }, { 'cache-control': 'no-store' });
      return;
    }
    res.writeHead(200, {
      'content-type': JSON_TYPE,
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(text);
  }

  async function loadCatalog(req) {
    const [multi, status, profiles, tree] = await Promise.all([
      readJsonSafe(path.join(distDir, 'multi.json'), null),
      readStatus(),
      readJsonSafe(path.join(distDir, 'profiles', 'index.json'), null),
      readJsonSafe(path.join(distDir, 'tree.json'), null),
    ]);
    return buildCatalog({ multi, status, profiles, tree, base: requestBase(req) });
  }

  async function serveSelection(req, res, token, kind = 'tvbox') {
    let selection;
    try {
      selection = decodeSelection(token);
    } catch (error) {
      return sendJson(res, 400, { error: 'invalid_selection', message: error.message });
    }
    if (kind === 'home' && selection.mode !== 'merged') {
      return sendJson(res, 400, { error: 'invalid_selection', message: 'home.json 仅支持 merged 模式' });
    }
    const catalog = await loadCatalog(req);
    const tvbox = await readJsonSafe(path.join(distDir, 'tvbox.json'), null);
    try {
      if (selection.mode === 'merged') {
        const doc = await buildMergedSelection(selection.ids, req, catalog, tvbox, kind);
        return sendJson(res, 200, doc, {
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
      }
      const doc = buildSelectionConfig({
        catalog,
        mode: selection.mode,
        ids: selection.ids,
        lives: tvbox?.lives,
      });
      // Bust client caches for source configs when a new build is published.
      if (catalog.buildId) {
        doc.urls = doc.urls.map((item) => ({
          ...item,
          url: `${item.url}${item.url.includes('?') ? '&' : '?'}v=${encodeURIComponent(catalog.buildId)}`,
        }));
      }
      return sendJson(res, 200, doc, {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
    } catch (error) {
      return sendJson(res, 400, { error: 'invalid_selection', message: error.message });
    }
  }

  async function buildMergedSelection(ids, req, catalog, tvbox, kind = 'tvbox') {
    const wanted = new Set(ids);
    const entries = (catalog.entries || []).filter((entry) => entry.selectable && wanted.has(entry.id));
    if (entries.length !== wanted.size) throw new Error('部分选中的单仓不存在');

    const cacheKey = `${catalog.buildId || ''}:${requestBase(req)}:${kind}:${[...wanted].sort().join('|')}`;
    const cached = mergedCache.get(cacheKey);
    if (cached) return cached;

    const parts = [];
    for (const entry of entries) {
      const file = path.resolve(distDir, entry.id);
      if (!file.startsWith(`${distDir}${path.sep}`)) throw new Error('非法单仓路径');
      const sourceConfig = await readJsonSafe(file, null);
      if (!sourceConfig || !Array.isArray(sourceConfig.sites)) {
        throw new Error(`单仓不是可合并配置：${entry.name}`);
      }
      parts.push({
        sourceId: entry.sourceId || entry.id,
        sourceName: entry.sourceName || entry.name,
        priority: entry.priority || 0,
        name: entry.name,
        config: sourceConfig,
        stale: false,
      });
    }

    const merged = mergeParts(parts, {
      ...config.settings,
      spiderStrategy: config.settings.spiderStrategy,
      homeSections: { ...(config.settings.homeSections || {}), prioritize: true },
    });
    let doc = merged.config;
    if (config.settings.localToken?.enabled) {
      doc = rewriteConfigCredentials(doc, config.settings.localToken.url);
    }

    const base = requestBase(req);
    const center = tvbox?.sites?.find((site) => site.key === 'hub-config');
    if (center) {
      let jar = center.jar;
      try {
        jar = `${base}${new URL(center.jar).pathname}`;
      } catch {
        // Keep a manually configured jar URL.
      }
      const site = { ...center, jar };
      if (!doc.sites.some((item) => item.key === 'hub-config')) {
        const sites = [...doc.sites];
        sites.splice(Math.min(1, sites.length), 0, site);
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

    const result = {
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
    if (mergedCache.size >= 20) mergedCache.delete(mergedCache.keys().next().value);
    mergedCache.set(cacheKey, result);
    return result;
  }

  async function serveProfile(req, res, id) {
    const doc = await readJsonSafe(path.join(distDir, 'profiles', `${id}.json`), null);
    if (!doc) return sendJson(res, 404, { error: 'profile_not_found' });
    const base = requestBase(req);
    const urls = (doc.urls || []).map((item) => {
      try {
        return { ...item, url: `${base}${new URL(item.url).pathname}` };
      } catch {
        return item;
      }
    });
    return sendJson(res, 200, { ...doc, urls }, {
      'cache-control': config.settings.publicBaseUrl ? 'public, max-age=60' : 'private, max-age=60',
      vary: 'Host, X-Forwarded-Proto',
    });
  }

  async function probeSource(req, res) {
    const sourceId = new URL(req.url || '/', 'http://localhost').searchParams.get('source') || '';
    const source = config.sources.find((item) => item.id === sourceId);
    if (!source) return sendJson(res, 404, { error: 'source_not_found' });
    const cached = probeCache.get(sourceId);
    if (cached && Date.now() - cached.at < 30_000) {
      return sendJson(res, 200, { ...cached.result, cached: true }, { 'cache-control': 'no-store' });
    }
    if (probeInFlight.has(sourceId)) {
      return sendJson(res, 429, { error: 'probe_in_progress' }, { 'cache-control': 'no-store' });
    }
    if (probeInFlight.size >= 2) {
      return sendJson(res, 429, { error: 'too_many_probes' }, { 'cache-control': 'no-store' });
    }

    probeInFlight.add(sourceId);
    try {
      const state = await loadState(config);
      const sourceState = getSourceState(state, source);
      const settings = { ...config.settings, cacheDir: config.cacheDir, sourceTimeoutMs: 25_000 };
      const result = await loadSource({
        source,
        state: sourceState,
        settings,
        logger: logger.child({ source: source.id, probe: true }),
      });
      const summary = {
        source: source.id,
        name: source.name,
        ok: Boolean(result.ok && !result.stale),
        stale: Boolean(result.stale),
        partial: Boolean(result.partial),
        kind: result.kind || null,
        parts: result.parts?.length || 0,
        sites: (result.parts || []).reduce((sum, part) => sum + (part.config?.sites?.length || 0), 0),
        latencyMs: result.latencyMs ?? null,
        error: result.error || null,
        warnings: result.warnings || [],
      };
      probeCache.set(sourceId, { at: Date.now(), result: summary });
      return sendJson(res, 200, summary, { 'cache-control': 'no-store' });
    } catch (error) {
      const summary = { source: source.id, name: source.name, ok: false, error: error.message };
      probeCache.set(sourceId, { at: Date.now(), result: summary });
      return sendJson(res, 200, summary, { 'cache-control': 'no-store' });
    } finally {
      probeInFlight.delete(sourceId);
    }
  }

  async function serveMetrics(req, res) {
    const status = await readStatus();
    setStatusGauges(metrics, status);
    const body = metrics.render();
    res.writeHead(200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'cache-control': 'no-store',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  }

  async function refresh(req, res) {
    const token = config.settings.server.adminToken;
    if (!token) {
      sendJson(res, 403, { error: 'refresh_disabled', hint: '设置 settings.server.adminToken 或 TVBOXHUB_TOKEN 后启用' });
      return;
    }
    const header = String(req.headers.authorization || '');
    const provided = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!safeEqual(provided, token)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }
    if (aggregator.isRunning()) {
      sendJson(res, 409, { error: 'already_running' });
      return;
    }

    const force = new URL(req.url || '/', 'http://localhost').searchParams.get('force') !== '0';
    aggregator.runOnce({ reason: 'api', force }).catch((error) => {
      logger.error('手动刷新失败', { error: error.message });
    });
    sendJson(res, 202, { ok: true, started: true, force, now: nowIso() });
  }

  async function serveMulti(req, res) {
    const status = await readStatus();
    const tvbox = await readJsonSafe(path.join(distDir, 'tvbox.json'), null);
    const staticMulti = await readJsonSafe(path.join(distDir, 'multi.json'), null);
    const base = requestBase(req);

    let urls;
    if (Array.isArray(staticMulti?.urls) && staticMulti.urls.length > 0) {
      // Reuse the published leaf list (including per-child URLs), but rewrite
      // its origin to the current request host unless a public base is fixed.
      urls = staticMulti.urls.map((item) => {
        if (config.settings.publicBaseUrl) return item;
        try {
          return { ...item, url: `${base}${new URL(item.url).pathname}` };
        } catch {
          return item;
        }
      });
    } else {
      urls = [{ name: '聚合全部', url: `${base}/tvbox.json` }];
      for (const source of status.sources || []) {
        if (!source.enabled || !source.parts) continue;
        urls.push({ name: source.name, url: `${base}/sources/${source.id}.json` });
      }
    }

    const doc = { urls };
    const lives = staticMulti?.lives || tvbox?.lives;
    if (Array.isArray(lives) && lives.length > 0) doc.lives = lives;

    const body = JSON.stringify(doc);
    const etag = `"${sha256(body).slice(0, 32)}"`;
    // Without an explicit publicBaseUrl the body reflects the request Host.
    // Mark it private and vary so a shared cache cannot poison other hosts.
    const cacheable = Boolean(config.settings.publicBaseUrl);
    const cacheControl = cacheable
      ? 'public, max-age=60, stale-while-revalidate=300'
      : 'private, max-age=60';
    if (matchesEtag(req, etag)) {
      res.writeHead(304, { etag, 'cache-control': cacheControl, vary: 'Host, X-Forwarded-Proto' });
      res.end();
      return;
    }
    res.writeHead(200, {
      'content-type': JSON_TYPE,
      'content-length': Buffer.byteLength(body),
      'cache-control': cacheControl,
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
      vary: 'Host, X-Forwarded-Proto',
      etag,
    });
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  }

  async function serveHostRewrittenConfig(req, res, pathname) {
    const relative = pathname.replace(/^\/+/, '');
    const file = path.resolve(distDir, relative);
    if (file !== distDir && !file.startsWith(`${distDir}${path.sep}`)) {
      return sendJson(res, 404, { error: 'not_found' });
    }
    const text = await readFileIfExists(file);
    if (!text) return sendJson(res, 404, { error: 'not_found' });
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      return sendJson(res, 500, { error: 'invalid_json' });
    }
    const base = requestBase(req);
    rewriteHubJar(doc, base);
    const body = JSON.stringify(doc);
    const etag = `"${sha256(body).slice(0, 32)}"`;
    if (matchesEtag(req, etag)) {
      res.writeHead(304, { etag, 'cache-control': 'private, max-age=60', vary: 'Host' });
      res.end();
      return;
    }
    res.writeHead(200, {
      'content-type': JSON_TYPE,
      'content-length': Buffer.byteLength(body),
      'cache-control': 'private, max-age=60',
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
      etag,
      vary: 'Host',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  }

  async function serveStatic(req, res, pathname) {
    const relative = pathname.replace(/^\/+/, '');
    if (!relative || relative.includes('..')) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    if (!/\.(json|txt|jar)$/i.test(relative)) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    const file = path.resolve(distDir, relative);
    if (file !== distDir && !file.startsWith(`${distDir}${path.sep}`)) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    let stat;
    try {
      stat = await fs.stat(file);
    } catch {
      if (relative === 'tvbox.json' || relative === 'multi.json') {
        sendJson(res, 503, { error: 'not_ready', hint: '首次聚合尚未完成' });
        return;
      }
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    if (!stat.isFile()) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }
    if (relative.endsWith('.jar')) {
      logger.info('jar 请求', {
        path: relative,
        bytes: stat.size,
        ua: String(req.headers['user-agent'] || '').slice(0, 120),
      });
    }

    const gzipWanted = acceptsGzip(req.headers['accept-encoding']);
    const gzPath = `${file}.gz`;
    let gzStat = null;
    if (gzipWanted) {
      gzStat = await fs.stat(gzPath).catch(() => null);
    }
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}${gzStat ? '-gz' : ''}"`;

    if (matchesEtag(req, etag)) {
      res.writeHead(304, {
        etag,
        'cache-control': cacheControlFor(relative),
        vary: 'Accept-Encoding',
      });
      res.end();
      return;
    }

    const headers = {
      'content-type': contentTypeFor(relative),
      'cache-control': cacheControlFor(relative),
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
      etag,
      vary: 'Accept-Encoding',
    };

    if (gzStat) {
      headers['content-encoding'] = 'gzip';
      headers['content-length'] = gzStat.size;
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(await fs.readFile(gzPath));
      return;
    }

    const body = await fs.readFile(file);
    headers['content-length'] = body.length;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  }

  function requestBase(req) {
    if (config.settings.publicBaseUrl) return config.settings.publicBaseUrl;
    const forwardedProto = config.settings.server.trustProxy
      ? String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
      : '';
    const rawHost = String(req.headers.host || '').trim();
    const proto = forwardedProto === 'https' || isTlsHost(rawHost) ? 'https' : 'http';
    const host = /^[A-Za-z0-9.\-:\[\]]+$/.test(rawHost)
      ? rawHost
      : `127.0.0.1:${config.settings.server.port}`;
    return `${proto}://${host}`;
  }

  async function readStatus() {
    return (
      (await readJsonSafe(config.statusPath, null)) || {
        schemaVersion: 1,
        ok: false,
        totals: { sources: 0, healthy: 0, degraded: 0, failed: 0, sites: 0 },
        sources: [],
        error: '尚未生成状态文件',
      }
    );
  }

  return server;
}

export function listen(server, { host, port }) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address());
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function rewriteHubJar(value, base) {
  if (Array.isArray(value)) {
    for (const item of value) rewriteHubJar(item, base);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (value.key === 'hub-config' && typeof value.jar === 'string') {
    try {
      const pathname = new URL(value.jar).pathname;
      value.jar = `${base}${pathname}`;
    } catch {
      // Keep an explicitly configured jar URL unchanged.
    }
  }
  for (const item of Object.values(value)) rewriteHubJar(item, base);
}

function isTlsHost(host) {
  return /(?:\.lhr\.life|\.trycloudflare\.com|\.serveousercontent\.com|\.ngrok-free\.app|\.loca\.lt|\.ts\.net)(?::\d+)?$/i.test(host);
}

function statusAgeSeconds(status) {
  const stamp = status?.checkedAt || status?.generatedAt;
  if (!stamp) return null;
  const parsed = Date.parse(stamp);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.round((Date.now() - parsed) / 1000));
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': JSON_TYPE,
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function acceptsGzip(header) {
  if (!header) return false;
  for (const part of String(header).split(',')) {
    const [token, ...params] = part.trim().split(';');
    const name = token.trim().toLowerCase();
    if (name !== 'gzip' && name !== '*') continue;
    let quality = 1;
    for (const param of params) {
      const match = /^\s*q=([0-9.]+)\s*$/i.exec(param);
      if (match) quality = Number(match[1]);
    }
    if (quality > 0) return true;
  }
  return false;
}

function matchesEtag(req, etag) {
  const header = String(req.headers['if-none-match'] || '');
  if (!header) return false;
  return header
    .split(',')
    .map((value) => value.trim().replace(/^W\//, ''))
    .some((value) => value === etag.replace(/^W\//, ''));
}

function cacheControlFor(relative) {
  if (relative.startsWith('index/') || relative.startsWith('history/')) return 'public, max-age=31536000, immutable';
  if (relative.startsWith('sources/')) return 'public, max-age=300, stale-while-revalidate=600';
  if (relative === 'status.json') return 'no-cache';
  if (relative.endsWith('.jar')) return 'public, max-age=300, stale-while-revalidate=600';
  return 'public, max-age=60, stale-while-revalidate=300';
}

function contentTypeFor(relative) {
  if (relative.endsWith('.json')) return JSON_TYPE;
  if (relative.endsWith('.txt')) return 'text/plain; charset=utf-8';
  if (relative.endsWith('.jar')) return 'application/java-archive';
  return 'application/octet-stream';
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
