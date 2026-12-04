import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/** Current time as ISO-8601 UTC string. */
export function nowIso(date = new Date()) {
  return date.toISOString();
}

export function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function shortHash(input, length = 8) {
  return sha256(String(input)).slice(0, length);
}

export function randomId(bytes = 6) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isHttpUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Resolve `ref` against `base`, returning null for unusable values. */
export function resolveUrl(base, ref) {
  if (typeof ref !== 'string' || ref.trim() === '') return null;
  try {
    return new URL(ref.trim(), base).toString();
  } catch {
    return null;
  }
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

/**
 * Write a file atomically: write to a temp file in the same directory, then
 * rename. Readers never observe a half-written JSON document.
 */
export async function atomicWrite(file, data, { mode } = {}) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${randomId(4)}`;
  try {
    await fs.writeFile(tmp, data, mode ? { mode } : undefined);
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function readFileIfExists(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Move a corrupt state file aside so the next run starts from a clean slate. */
export async function renameCorrupt(file) {
  const target = `${file}.corrupt-${Date.now()}`;
  await fs.rename(file, target);
  return target;
}

export async function readJson(file, fallback = null) {
  const text = await readFileIfExists(file);
  if (text === null) return fallback;
  return JSON.parse(text);
}

/** Like readJson, but returns the fallback for corrupt files instead of throwing. */
export async function readJsonSafe(file, fallback = null) {
  try {
    return await readJson(file, fallback);
  } catch {
    return fallback;
  }
}

export async function writeJson(file, value, { pretty = false } = {}) {
  const body = pretty ? `${JSON.stringify(value, null, 2)}\n` : JSON.stringify(value);
  await atomicWrite(file, body);
  return body;
}

/** JSON with recursively sorted object keys, used for stable hashing. */
export function stableStringify(value) {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortDeep(value[key]);
    return out;
  }
  return value;
}

export function hashObject(value) {
  return sha256(stableStringify(value));
}

/**
 * Run `fn` over `items` with at most `limit` concurrent executions.
 * Rejects with the first error only after all workers have settled.
 */
export async function mapLimit(items, limit, fn) {
  const list = Array.from(items);
  if (list.length === 0) return [];
  const results = new Array(list.length);
  let cursor = 0;
  let firstError = null;
  const workerCount = Math.max(1, Math.min(Number(limit) || 1, list.length));

  async function worker() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      try {
        results[index] = await fn(list[index], index);
      } catch (error) {
        if (!firstError) firstError = error;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (firstError) throw firstError;
  return results;
}

/** Escape a Prometheus label value. */
export function escapePromLabel(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '?';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

export function formatMs(ms) {
  if (!Number.isFinite(ms)) return '?';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Block private / link-local / loopback targets. Used for URLs discovered
 * inside remote configs (never for operator-configured mirror URLs).
 */
export function isPrivateHostname(hostname) {
  if (!hostname) return true;
  const host = String(hostname)
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }
  if (host === '::' || host === '::1' || host === '0.0.0.0') return true;
  if (host.includes(':')) {
    if (/^f[cd][0-9a-f]{2}:/.test(host)) return true; // fc00::/7 unique local
    if (/^fe[89ab][0-9a-f]:/.test(host)) return true; // fe80::/10 link local
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
    if (mapped) return isPrivateHostname(mapped[1]);
    // Node normalizes IPv4-mapped addresses to hex: ::ffff:7f00:1.
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mappedHex) return isPrivateHostname(hexToIpv4(mappedHex[1], mappedHex[2]));
    // Deprecated IPv4-compatible form: ::7f00:1.
    const compatibleHex = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (compatibleHex) return isPrivateHostname(hexToIpv4(compatibleHex[1], compatibleHex[2]));
    return false;
  }
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function hexToIpv4(highHex, lowHex) {
  const high = Number.parseInt(highHex, 16);
  const low = Number.parseInt(lowHex, 16);
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

/** Sanitize an arbitrary label into a URL- and filesystem-safe slug. */
export function slugify(value, fallback = 'item') {
  const ascii = String(value ?? '')
    .normalize('NFKD')
    .replace(/[^\w\s.-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_.]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return ascii || `${fallback}-${shortHash(value, 4)}`;
}

export function truncate(value, max = 500) {
  const text = String(value ?? '');
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const item = value.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}
