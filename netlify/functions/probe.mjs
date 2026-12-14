import { parseLooseJson } from '../../src/lib/loose-json.js';
import { decodeConfigBuffer } from '../../src/lib/decoder.js';

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'x-content-type-options': 'nosniff',
};

export async function handler(event) {
  const sourceId = new URL(event.rawUrl || `http://local${event.path || '/'}`).searchParams.get('source') || '';
  try {
    const origin = siteOrigin(event);
    const runtime = await fetchJson(`${origin}/api/runtime.json`);
    const source = runtime.sources?.[sourceId];
    if (!source) return json(404, { error: 'source_not_found' });

    const started = Date.now();
    let lastError = '';
    for (const url of source.urls || []) {
      try {
        const response = await fetch(url, {
          signal: AbortSignal.timeout(Math.min(Number(source.sourceTimeoutMs) || 10000, 15000)),
          headers: { 'cache-control': 'no-cache' },
        });
        if (!response.ok) {
          lastError = `HTTP ${response.status}`;
          continue;
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        const text = buffer.toString('utf8');
        const raw = parseLooseJson(decodeConfigBuffer(buffer, text));
        const sites = Array.isArray(raw?.sites) ? raw.sites.length : 0;
        const parts = Array.isArray(raw?.urls) ? raw.urls.length : 1;
        return json(200, {
          ok: true,
          sites,
          parts,
          latencyMs: Date.now() - started,
          url,
        });
      } catch (error) {
        lastError = error.message;
      }
    }
    return json(200, { ok: false, error: lastError || 'no_upstream_url', latencyMs: Date.now() - started });
  } catch (error) {
    return json(400, { ok: false, error: error.message });
  }
}

function siteOrigin(event) {
  if (process.env.URL) return String(process.env.URL).replace(/\/+$/, '');
  const host = event.headers?.host || event.headers?.Host;
  if (host) return `${host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https'}://${host}`;
  return 'https://aio-source.netlify.app';
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response.json();
}

function json(statusCode, body) {
  return { statusCode, headers: HEADERS, body: JSON.stringify(body) };
}
