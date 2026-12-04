import { isHttpUrl, isPrivateHostname, resolveUrl, sleep } from './util.js';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 11; TVBox) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36 tvbox-hub/0.1';

const DEFAULT_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.6',
  'accept-encoding': 'gzip, deflate, br',
  'cache-control': 'no-cache',
};

export class FetchError extends Error {
  constructor(message, { url, status, retryable = false, cause, attempts } = {}) {
    super(message);
    this.name = 'FetchError';
    this.url = url;
    this.status = status;
    this.retryable = retryable;
    if (cause) this.cause = cause;
    if (attempts) this.attempts = attempts;
  }
}

function isRetryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * Fetch a text document with timeout, retries, conditional GET and a hard
 * response-size limit. Only http(s) URLs are accepted.
 */
export async function fetchText(url, options = {}) {
  const {
    timeoutMs = 15000,
    retries = 1,
    maxBytes = 8 * 1024 * 1024,
    userAgent = DEFAULT_USER_AGENT,
    headers = {},
    etag,
    lastModified,
    etagUrl,
    signal,
    logger,
    blockPrivateHosts = false,
    redirectsLeft = 5,
  } = options;

  if (!isHttpUrl(url)) {
    throw new FetchError(`不支持的 URL（仅允许 http/https）：${url}`, { url });
  }
  if (blockPrivateHosts && isPrivateHostname(new URL(url).hostname)) {
    throw new FetchError(`拒绝内网/保留地址：${url}`, { url });
  }

  let lastError;
  const maxAttempts = Math.max(1, Math.min(Number(retries) + 1, 6));

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const startedAt = Date.now();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const requestHeaders = { ...DEFAULT_HEADERS, ...headers, 'user-agent': userAgent };

    // Conditional GET is only valid for the exact URL that produced the cache.
    if (etag && etagUrl === url) requestHeaders['if-none-match'] = etag;
    if (lastModified && etagUrl === url) requestHeaders['if-modified-since'] = lastModified;

    try {
      const response = await fetch(url, {
        redirect: blockPrivateHosts ? 'manual' : 'follow',
        signal: combined,
        headers: requestHeaders,
      });

      // Redirects are followed manually when the caller asked us to block
      // private targets, otherwise a public URL could bounce to 169.254.169.254.
      if (blockPrivateHosts && isRedirect(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) throw new FetchError('重定向缺少 Location', { url, status: response.status });
        if (redirectsLeft <= 0) throw new FetchError('重定向次数过多', { url });
        const nextUrl = resolveUrl(url, location);
        if (!nextUrl || !isHttpUrl(nextUrl)) {
          throw new FetchError(`重定向到不支持的地址：${location}`, { url });
        }
        if (isPrivateHostname(new URL(nextUrl).hostname)) {
          throw new FetchError(`拒绝重定向到内网/保留地址：${nextUrl}`, { url: nextUrl });
        }
        return fetchText(nextUrl, {
          ...options,
          etag: undefined,
          lastModified: undefined,
          etagUrl: undefined,
          redirectsLeft: redirectsLeft - 1,
        });
      }

      if (response.status === 304) {
        return {
          status: 304,
          notModified: true,
          text: '',
          etag: response.headers.get('etag') || etag || null,
          lastModified: response.headers.get('last-modified') || lastModified || null,
          finalUrl: response.url || url,
          bytes: 0,
          buffer: Buffer.alloc(0),
          elapsedMs: Date.now() - startedAt,
          contentType: response.headers.get('content-type') || '',
        };
      }

      if (!response.ok) {
        const retryable = isRetryableStatus(response.status);
        const error = new FetchError(`HTTP ${response.status} ${response.statusText}`.trim(), {
          url,
          status: response.status,
          retryable,
        });
        if (!retryable || attempt === maxAttempts - 1) throw error;
        lastError = error;
        await backoff(attempt, response.headers.get('retry-after'));
        continue;
      }

      const declaredLength = Number(response.headers.get('content-length') || 0);
      if (declaredLength > maxBytes) {
        throw new FetchError(`响应过大（${declaredLength} 字节 > 上限 ${maxBytes}）`, {
          url,
          status: response.status,
        });
      }

      const buffer = await readResponseBody(response, maxBytes, url);

      return {
        status: response.status,
        notModified: false,
        text: decodeBody(buffer, response.headers.get('content-type')),
        etag: response.headers.get('etag') || null,
        lastModified: response.headers.get('last-modified') || null,
        finalUrl: response.url || url,
        bytes: buffer.length,
        buffer,
        elapsedMs: Date.now() - startedAt,
        contentType: response.headers.get('content-type') || '',
      };
    } catch (error) {
      const normalized = normalizeFetchError(error, url);
      const canRetry = normalized.retryable && attempt < maxAttempts - 1 && !signal?.aborted;
      if (!canRetry) throw normalized;
      lastError = normalized;
      logger?.debug?.('fetch retry', { url, attempt: attempt + 1, error: normalized.message });
      await backoff(attempt);
    }
  }

  throw lastError || new FetchError('请求失败', { url });
}

/** Try mirrors in order; returns the first success and the attempt log. */
export async function fetchWithMirrors(urls, options = {}) {
  const attempts = [];
  for (const url of urls) {
    try {
      const result = await fetchText(url, options);
      return { ...result, attempts };
    } catch (error) {
      attempts.push({ url, error: error.message, status: error.status ?? null });
    }
  }
  throw new FetchError(
    `所有镜像均失败：${attempts.map((item) => `${item.url} (${item.error})`).join(' | ')}`,
    { attempts, url: urls[0] },
  );
}

async function backoff(attempt, retryAfter) {
  const retryAfterSeconds = Number(retryAfter);
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    await sleep(Math.min(retryAfterSeconds * 1000, 5000));
    return;
  }
  const delay = Math.min(300 * 2 ** attempt + Math.random() * 200, 3000);
  await sleep(delay);
}

function normalizeFetchError(error, url) {
  if (error instanceof FetchError) return error;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return new FetchError('请求超时或已取消', { url, retryable: true, cause: error });
  }
  const message = error?.cause?.message || error?.message || String(error);
  return new FetchError(`网络错误：${message}`, { url, retryable: true, cause: error });
}

/** Decode a buffer using the charset from Content-Type, with BOM sniffing. */
async function readResponseBody(response, maxBytes, url) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FetchError(`响应过大（超过上限 ${maxBytes} 字节）`, { url, status: response.status });
      }
      chunks.push(chunk);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already released by cancel()
    }
  }
  return Buffer.concat(chunks, total);
}

function isRedirect(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export function decodeBody(buffer, contentType = '') {
  let charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || '')?.[1];
  if (charset) {
    const lowered = charset.toLowerCase();
    if (lowered === 'gb2312' || lowered === 'gb_2312-80') charset = 'gbk';
  } else if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    charset = 'utf-8';
  } else if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    charset = 'utf-16le';
  } else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    charset = 'utf-16be';
  } else {
    charset = 'utf-8';
  }

  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}
