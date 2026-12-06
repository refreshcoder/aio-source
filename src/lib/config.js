import path from 'node:path';
import { readFileIfExists } from './util.js';
import { parseLooseJson } from './loose-json.js';
import { ConfigError } from './normalize.js';

export const DEFAULT_SETTINGS = {
  refreshIntervalMinutes: 4320,
  fetchTimeoutMs: 15000,
  fetchRetries: 1,
  maxBytes: 8 * 1024 * 1024,
  concurrency: 4,
  childConcurrency: 6,
  maxNestedDepth: 2,
  maxChildrenPerMulti: 60,
  maxChildrenPerSource: 200,
  sourceTimeoutMs: 120000,
  staleTtlHours: 72,
  minSitesPerSource: 1,
  maxSites: 800,
  maxSitesPerSource: 500,
  maxParses: 40,
  maxLives: 120,
  spiderStrategy: 'compatible',
  aggregationMode: 'single',
  multiMode: 'leaves',
  homeSections: {
    enabled: true,
    max: 6,
  },
  credentials: {
    enabled: false,
    file: 'config/credentials.json',
    path: 'credential',
    token: '',
  },
  configCenter: {
    enabled: false,
    name: '⚙ 聚合配置中心',
    jar: '',
    url: '',
  },
  localToken: {
    enabled: false,
    url: 'http://127.0.0.1:15978/token.json',
    configUrl: 'http://127.0.0.1:15978/config',
  },
  historyKeep: 24,
  publishDir: 'dist',
  dataDir: 'data',
  publicBaseUrl: '',
  allowPrivateHosts: false,
  userAgent: '',
  logLevel: 'info',
  server: {
    host: '127.0.0.1',
    port: 8080,
    adminToken: '',
    trustProxy: false,
  },
  breaker: {
    failureThreshold: 3,
    cooldownMinutes: 10,
    maxCooldownMinutes: 180,
  },
};

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,48}$/;

/**
 * Load and validate config/sources.json.
 * JSONC (comments / trailing commas) is accepted, and a handful of env vars
 * override the file so container deployments need no config edits.
 */
export async function loadConfig({ file, env = process.env, cwd = process.cwd() } = {}) {
  const configPath = path.resolve(cwd, file || env.TVBOXHUB_CONFIG || 'config/sources.json');
  const text = await readFileIfExists(configPath);
  if (text === null) {
    throw new ConfigError(`找不到配置文件：${configPath}\n可先执行：node src/cli.js init`);
  }

  let raw;
  try {
    raw = parseLooseJson(text);
  } catch (error) {
    throw new ConfigError(`配置文件不是合法 JSON：${configPath}\n${error.message}`, { cause: error });
  }

  return buildConfig(raw, { configPath, cwd, env });
}

export function buildConfig(raw, { configPath = 'config/sources.json', cwd = process.cwd(), env = process.env } = {}) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('配置根节点必须是 JSON 对象');
  }

  const settings = mergeSettings(raw.settings || {});
  applyEnvOverrides(settings, env);

  if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
    errors.push('sources 必须是非空数组');
  }

  const sources = [];
  const seenIds = new Set();
  for (const [index, item] of (raw.sources || []).entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`sources[${index}] 必须是对象`);
      continue;
    }
    const id = typeof item.id === 'string' ? item.id.trim().toLowerCase() : '';
    if (!ID_PATTERN.test(id)) {
      errors.push(`sources[${index}].id 非法（仅允许小写字母、数字、- 和 _，且以字母或数字开头）：${item.id}`);
      continue;
    }
    if (seenIds.has(id)) {
      errors.push(`sources[${index}].id 重复：${id}`);
      continue;
    }
    seenIds.add(id);

    const normalizedUrls = normalizeUrls(item);
    if (normalizedUrls.length === 0) {
      errors.push(`源 ${id} 缺少合法的 urls（仅支持 http/https）`);
      continue;
    }
    const { urls, configKey } = splitConfigKey(normalizedUrls, item.configKey);

    sources.push({
      id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id,
      priority: Number.isFinite(Number(item.priority))
        ? Math.max(0, Math.min(10000, Number(item.priority)))
        : 50,
      enabled: item.enabled !== false,
      tags: Array.isArray(item.tags) ? item.tags.filter((tag) => typeof tag === 'string') : [],
      urls,
      headers: normalizeHeaders(item.headers),
      allowCredentials: item.allowCredentials === true,
      configKey,
      note: typeof item.note === 'string' ? item.note : '',
    });
  }

  if (sources.length > 0 && !sources.some((source) => source.enabled)) {
    errors.push('至少需要启用一个源（sources[].enabled 不能全部为 false）');
  }

  validateSettings(settings, errors);

  if (errors.length > 0) {
    throw new ConfigError(`配置无效（${configPath}）：\n${errors.map((item) => `  - ${item}`).join('\n')}`);
  }

  const root = cwd;
  const distDir = path.resolve(root, settings.publishDir);
  const dataDir = path.resolve(root, settings.dataDir);

  return {
    configPath,
    root,
    settings,
    sources,
    distDir,
    dataDir,
    cacheDir: path.join(dataDir, 'cache'),
    statePath: path.join(dataDir, 'state.json'),
    manifestPath: path.join(distDir, 'manifest.json'),
    statusPath: path.join(distDir, 'status.json'),
    raw,
  };
}

function mergeSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
  const merged = {
    ...DEFAULT_SETTINGS,
    ...input,
    server: { ...DEFAULT_SETTINGS.server, ...(input.server || {}) },
    breaker: { ...DEFAULT_SETTINGS.breaker, ...(input.breaker || {}) },
    homeSections: { ...DEFAULT_SETTINGS.homeSections, ...(input.homeSections || {}) },
    credentials: { ...DEFAULT_SETTINGS.credentials, ...(input.credentials || {}) },
    configCenter: { ...DEFAULT_SETTINGS.configCenter, ...(input.configCenter || {}) },
    localToken: { ...DEFAULT_SETTINGS.localToken, ...(input.localToken || {}) },
  };
  if (typeof merged.publicBaseUrl === 'string') merged.publicBaseUrl = merged.publicBaseUrl.trim().replace(/\/+$/, '');
  return merged;
}

function applyEnvOverrides(settings, env) {
  if (env.TVBOXHUB_PORT) settings.server.port = Number(env.TVBOXHUB_PORT);
  if (env.TVBOXHUB_HOST) settings.server.host = env.TVBOXHUB_HOST;
  if (env.TVBOXHUB_TOKEN) settings.server.adminToken = env.TVBOXHUB_TOKEN;
  if (env.TVBOXHUB_PUBLIC_BASE_URL) {
    settings.publicBaseUrl = env.TVBOXHUB_PUBLIC_BASE_URL.trim().replace(/\/+$/, '');
  }
  if (env.TVBOXHUB_LOG_LEVEL) settings.logLevel = env.TVBOXHUB_LOG_LEVEL;
  if (env.TVBOXHUB_REFRESH_MINUTES) settings.refreshIntervalMinutes = Number(env.TVBOXHUB_REFRESH_MINUTES);
}

function splitConfigKey(urls, explicitKey) {
  let configKey = typeof explicitKey === 'string' ? explicitKey.trim() : '';
  const clean = [];
  for (const url of urls) {
    const match = /;pk;([^;]+)$/i.exec(url);
    if (!match) {
      clean.push(url);
      continue;
    }
    if (!configKey) configKey = decodeURIComponent(match[1]);
    clean.push(url.slice(0, match.index));
  }
  return { urls: clean, configKey };
}

function normalizeHeaders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const headers = {};
  for (const [key, value] of Object.entries(raw).slice(0, 30)) {
    if (typeof value === 'string' || typeof value === 'number') headers[key] = String(value);
  }
  return headers;
}

function normalizeUrls(item) {
  const candidates = [];
  if (Array.isArray(item.urls)) candidates.push(...item.urls);
  if (typeof item.url === 'string') candidates.push(item.url);
  const seen = new Set();
  const urls = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const value = candidate.trim();
    if (!value || seen.has(value)) continue;
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    seen.add(value);
    urls.push(value);
  }
  return urls;
}

function validateSettings(settings, errors) {
  const integer = (key, min, max) => {
    const value = settings[key];
    if (!Number.isInteger(value) || value < min || value > max) {
      errors.push(`settings.${key} 必须是 ${min}..${max} 的整数（当前 ${value}）`);
    }
  };

  integer('refreshIntervalMinutes', 1, 10080);
  integer('fetchTimeoutMs', 1000, 120000);
  integer('fetchRetries', 0, 5);
  integer('concurrency', 1, 32);
  integer('childConcurrency', 1, 32);
  integer('maxNestedDepth', 1, 5);
  integer('maxChildrenPerMulti', 1, 500);
  integer('maxChildrenPerSource', 1, 5000);
  integer('sourceTimeoutMs', 5000, 600000);
  integer('staleTtlHours', 1, 24 * 365);
  integer('minSitesPerSource', 1, 10000);
  integer('maxSites', 1, 20000);
  integer('maxSitesPerSource', 1, 20000);
  integer('maxParses', 0, 500);
  integer('maxLives', 0, 1000);
  integer('historyKeep', 0, 500);
  integer('maxBytes', 1024, 64 * 1024 * 1024);

  if (typeof settings.allowPrivateHosts !== 'boolean') {
    errors.push('settings.allowPrivateHosts 必须是布尔值');
  }
  if (typeof settings.server.trustProxy !== 'boolean') {
    errors.push('settings.server.trustProxy 必须是布尔值');
  }
  if (typeof settings.server.adminToken !== 'string') {
    errors.push('settings.server.adminToken 必须是字符串');
  }
  if (typeof settings.userAgent !== 'string') {
    errors.push('settings.userAgent 必须是字符串');
  }
  if (typeof settings.publicBaseUrl !== 'string') {
    errors.push('settings.publicBaseUrl 必须是字符串');
  }
  if (settings.minSitesPerSource > settings.maxSitesPerSource) {
    errors.push('settings.minSitesPerSource 不能大于 maxSitesPerSource');
  }
  if (settings.minSitesPerSource > settings.maxSites) {
    errors.push('settings.minSitesPerSource 不能大于 maxSites');
  }
  if (!['compatible', 'all'].includes(settings.spiderStrategy)) {
    errors.push(`settings.spiderStrategy 只能是 compatible 或 all（当前 ${settings.spiderStrategy}）`);
  }
  if (!['single', 'merged'].includes(settings.aggregationMode)) {
    errors.push(`settings.aggregationMode 只能是 single 或 merged（当前 ${settings.aggregationMode}）`);
  }
  if (!['leaves', 'sources'].includes(settings.multiMode)) {
    errors.push(`settings.multiMode 只能是 leaves 或 sources（当前 ${settings.multiMode}）`);
  }
  if (typeof settings.homeSections.enabled !== 'boolean') {
    errors.push('settings.homeSections.enabled 必须是布尔值');
  }
  if (!Number.isInteger(settings.homeSections.max) || settings.homeSections.max < 1 || settings.homeSections.max > 20) {
    errors.push('settings.homeSections.max 必须是 1..20 的整数');
  }
  if (typeof settings.credentials.enabled !== 'boolean') {
    errors.push('settings.credentials.enabled 必须是布尔值');
  }
  if (typeof settings.credentials.file !== 'string' || !settings.credentials.file.trim()) {
    errors.push('settings.credentials.file 不能为空');
  }
  if (typeof settings.credentials.path !== 'string' || !/^[a-z0-9_-]+$/i.test(settings.credentials.path)) {
    errors.push('settings.credentials.path 只能包含字母、数字、- 和 _');
  }
  if (typeof settings.credentials.token !== 'string' || !/^[A-Za-z0-9_-]*$/.test(settings.credentials.token)) {
    errors.push('settings.credentials.token 只能包含字母、数字、- 和 _');
  }
  if (typeof settings.configCenter.enabled !== 'boolean') {
    errors.push('settings.configCenter.enabled 必须是布尔值');
  }
  if (typeof settings.configCenter.name !== 'string' || !settings.configCenter.name.trim()) {
    errors.push('settings.configCenter.name 不能为空');
  }
  for (const key of ['jar', 'url']) {
    if (typeof settings.configCenter[key] !== 'string') {
      errors.push(`settings.configCenter.${key} 必须是字符串`);
    }
  }
  if (settings.localToken.enabled && !settings.configCenter.enabled) {
    errors.push('启用 localToken 时必须同时启用 configCenter（否则本地 server 没有入口启动）');
  }
  if (typeof settings.localToken.enabled !== 'boolean') {
    errors.push('settings.localToken.enabled 必须是布尔值');
  }
  for (const key of ['url', 'configUrl']) {
    if (typeof settings.localToken[key] !== 'string' || !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(settings.localToken[key])) {
      errors.push(`settings.localToken.${key} 必须是 127.0.0.1/localhost 的 http URL`);
    }
  }
  if (!['debug', 'info', 'warn', 'error', 'silent'].includes(settings.logLevel)) {
    errors.push(`settings.logLevel 非法：${settings.logLevel}`);
  }
  if (typeof settings.publishDir !== 'string' || !settings.publishDir.trim()) {
    errors.push('settings.publishDir 不能为空');
  }
  if (typeof settings.dataDir !== 'string' || !settings.dataDir.trim()) {
    errors.push('settings.dataDir 不能为空');
  }
  if (settings.publicBaseUrl) {
    try {
      const url = new URL(settings.publicBaseUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('bad protocol');
    } catch {
      errors.push(`settings.publicBaseUrl 必须是 http(s) URL：${settings.publicBaseUrl}`);
    }
  }
  if (!Number.isInteger(settings.server.port) || settings.server.port < 0 || settings.server.port > 65535) {
    errors.push(`settings.server.port 非法：${settings.server.port}`);
  }
  if (typeof settings.server.host !== 'string' || !settings.server.host) {
    errors.push('settings.server.host 不能为空');
  }
  if (!Number.isInteger(settings.breaker.failureThreshold) || settings.breaker.failureThreshold < 1) {
    errors.push('settings.breaker.failureThreshold 必须是正整数');
  }
  if (!Number.isInteger(settings.breaker.cooldownMinutes) || settings.breaker.cooldownMinutes < 1) {
    errors.push('settings.breaker.cooldownMinutes 必须是正整数');
  }
  if (settings.breaker.maxCooldownMinutes < settings.breaker.cooldownMinutes) {
    errors.push('settings.breaker.maxCooldownMinutes 不能小于 cooldownMinutes');
  }
}
