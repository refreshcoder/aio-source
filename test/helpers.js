import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildConfig } from '../src/lib/config.js';
import { createLogger } from '../src/lib/log.js';
import { Metrics } from '../src/lib/metrics.js';
import { Aggregator } from '../src/lib/aggregate.js';

export async function tempDir(prefix = 'tvboxhub-test-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export function quietLogger() {
  return createLogger({ level: 'silent', pretty: false });
}

/**
 * Start a local upstream. `routes` maps a pathname to either a plain object
 * `{ status, body, headers }` or a function `(req, res)`.
 */
export async function startUpstream(routes = {}) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    hits.push({ pathname, headers: req.headers });
    const route = routes[pathname];
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    if (typeof route === 'function') {
      route(req, res);
      return;
    }
    const etag = route.headers?.etag;
    if (etag && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag });
      res.end();
      return;
    }
    const body = typeof route.body === 'string' ? route.body : JSON.stringify(route.body ?? {});
    res.writeHead(route.status ?? 200, { 'content-type': 'application/json', ...(route.headers || {}) });
    res.end(body);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      }),
  };
}

export function makeConfig(tmp, raw) {
  return buildConfig(raw, {
    cwd: tmp,
    configPath: path.join(tmp, 'config', 'sources.json'),
  });
}

export async function buildOnce(config, { force = true, reason = 'test' } = {}) {
  const logger = quietLogger();
  const metrics = new Metrics();
  const aggregator = await new Aggregator({ config, logger, metrics }).init();
  const result = await aggregator.runOnce({ reason, force });
  return { result, aggregator, metrics, logger };
}

export async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

export function baseSettings(overrides = {}) {
  return {
    publishDir: 'dist',
    dataDir: 'data',
    concurrency: 2,
    childConcurrency: 2,
    fetchTimeoutMs: 3000,
    sourceTimeoutMs: 10000,
    staleTtlHours: 72,
    allowPrivateHosts: true,
    publicBaseUrl: 'http://hub.test',
    aggregationMode: 'merged',
    multiMode: 'leaves',
    refreshIntervalMinutes: 30,
    ...overrides,
  };
}
