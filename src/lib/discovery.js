import http from 'node:http';
import https from 'node:https';
import { sleep } from './util.js';

const DEFAULT_BASE = 'https://www.juwanhezi.com';

/**
 * Discover public TVBox configs from juwanhezi.com's jsonlist page.
 *
 * The page renders 20 rows and then loads more through POST /ajax/load.
 * We parse the rendered HTML instead of relying on an internal JSON API,
 * because that API is not documented and changes without notice.
 */
export async function discoverJuwanhezi({ baseUrl = DEFAULT_BASE, timeoutMs = 15000, maxPages = 20 } = {}) {
  const rows = [];
  for (const type of ['one', 'many', 'local']) {
    for (let page = 1; page <= maxPages; page += 1) {
      const html =
        page === 1
          ? await requestText(`${baseUrl}/jsonlist?type=${type}`, { timeoutMs })
          : await requestText(`${baseUrl}/ajax/load`, {
              method: 'POST',
              timeoutMs,
              body: new URLSearchParams({
                page: 'source',
                type,
                action: 'load',
                paged: String(page),
                append: 'list-home',
              }).toString(),
              headers: {
                'content-type': 'application/x-www-form-urlencoded',
                'x-requested-with': 'XMLHttpRequest',
              },
            });
      const parsed = parseJuwanheziRows(html).map((row) => ({ ...row, type }));
      if (parsed.length === 0) break;
      rows.push(...parsed);
      await sleep(250);
    }
  }
  return dedupe(rows);
}

export function parseJuwanheziRows(html) {
  if (typeof html !== 'string' || !html.includes('data-name=')) return [];
  const blocks = html.split('<div class="py-2 row border-bottom">').slice(1);
  const rows = [];
  for (const block of blocks) {
    const name = decodeEntities(match(block, /<label[^>]*>([\s\S]*?)<\/label>/));
    const url = decodeEntities(match(block, /value="([^"]+)"/));
    const status = match(block, /data-status="([^"]*)"/);
    const speed = Number(match(block, /data-speed="([^"]*)"/) || 0);
    const time = match(block, /data-time="([^"]*)"/);
    if (!name || !url || !/^https?:\/\//i.test(url)) continue;
    rows.push({ name, url, status, speed: Number.isFinite(speed) ? speed : 0, time });
  }
  return rows;
}

function dedupe(rows) {
  const byUrl = new Map();
  for (const row of rows) {
    const existing = byUrl.get(row.url);
    if (!existing) {
      byUrl.set(row.url, row);
      continue;
    }
    const better =
      (row.status === '0' && existing.status !== '0') ||
      (row.status === existing.status && row.speed < existing.speed);
    if (better) byUrl.set(row.url, row);
  }
  return [...byUrl.values()].sort(
    (a, b) => (a.status === '0' ? 0 : 1) - (b.status === '0' ? 0 : 1) || a.speed - b.speed,
  );
}

function match(text, regex) {
  return regex.exec(text)?.[1]?.trim() || '';
}

function decodeEntities(value) {
  return String(value)
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

export async function requestText(url, { method = 'GET', body, headers = {}, timeoutMs = 15000, redirects = 5 } = {}) {
  if (redirects < 0) throw new Error('重定向次数过多');
  const target = new URL(url);
  const client = target.protocol === 'https:' ? https : http;
  const payload = body ? Buffer.from(body) : null;
  const requestHeaders = {
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
    referer: `${target.origin}/jsonlist`,
    accept: 'text/html,application/json,*/*',
    ...headers,
  };
  if (payload) requestHeaders['content-length'] = String(payload.length);

  return new Promise((resolve, reject) => {
    const req = client.request(
      target,
      { method, headers: requestHeaders, timeout: timeoutMs },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, target).toString();
          requestText(next, { method: 'GET', headers, timeoutMs, redirects: redirects - 1 }).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`HTTP ${status} ${res.statusMessage || ''}`.trim()));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > 10 * 1024 * 1024) {
            req.destroy(new Error('响应过大'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let text = Buffer.concat(chunks, total).toString('utf8');
          // Some AJAX responses JSON-encode the HTML fragment.
          if (text.startsWith('"')) {
            try {
              text = JSON.parse(text);
            } catch {
              // keep the raw body
            }
          }
          resolve(text);
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
