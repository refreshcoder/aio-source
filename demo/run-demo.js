#!/usr/bin/env node
/**
 * Self-contained demo: starts three mock upstreams, builds the aggregate once,
 * then serves it on http://127.0.0.1:8090 (no external network required).
 *
 *   npm run demo
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConfig } from '../src/lib/config.js';
import { Aggregator } from '../src/lib/aggregate.js';
import { createLogger } from '../src/lib/log.js';
import { Metrics } from '../src/lib/metrics.js';
import { createHubServer, listen } from '../src/lib/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME = path.join(ROOT, 'demo', '.runtime');
const PORT = Number(process.argv[2] || 8090);

const single = {
  spider: 'https://demo.invalid/spider.jar;md5;demo',
  sites: [
    { key: 'demo_csp', name: '演示 · 爬虫站点', type: 3, api: 'csp_Demo' },
    { key: 'demo_xml', name: '演示 · XML 站点', type: 1, api: 'https://demo.invalid/tv.xml' },
  ],
  parses: [{ name: '演示解析', type: 1, url: 'https://demo.invalid/parse' }],
  lives: [{ name: '演示直播', url: 'https://demo.invalid/live.m3u' }],
};

const multi = {
  urls: [
    { name: '子仓 A', url: '/child-a.json' },
    { name: '子仓 B', url: '/child-b.json' },
  ],
};

const childA = {
  spider: 'https://demo.invalid/spider.jar;md5;demo',
  sites: [
    { key: 'child_a1', name: '子仓 A · 站点 1', type: 3, api: 'csp_ChildA' },
    { key: 'child_a2', name: '子仓 A · 站点 2', type: 1, api: 'https://demo.invalid/a2.xml' },
  ],
};

const childB = {
  spider: 'https://demo.invalid/spider-b.jar;md5;other',
  sites: [{ key: 'child_b1', name: '子仓 B · 站点', type: 3, api: 'csp_ChildB' }],
};

function route(map) {
  return http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    const body = map[pathname];
    if (body === undefined) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  });
}

async function main() {
  await fs.rm(RUNTIME, { recursive: true, force: true });
  await fs.mkdir(RUNTIME, { recursive: true });

  const upstream = route({
    '/single.json': single,
    '/multi.json': multi,
    '/child-a.json': childA,
    '/child-b.json': childB,
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const config = buildConfig(
    {
      settings: {
        publishDir: path.join(RUNTIME, 'dist'),
        dataDir: path.join(RUNTIME, 'data'),
        allowPrivateHosts: true,
        fetchTimeoutMs: 3000,
        refreshIntervalMinutes: 30,
        server: { host: '127.0.0.1', port: PORT, trustProxy: true },
      },
      sources: [
        {
          id: 'demo-single',
          name: '演示单仓',
          priority: 100,
          urls: [`${upstreamUrl}/single.json`],
        },
        {
          id: 'demo-multi',
          name: '演示多仓',
          priority: 90,
          urls: [`${upstreamUrl}/multi.json`],
        },
        {
          id: 'demo-mirror',
          name: '演示镜像故障转移',
          priority: 80,
          // First mirror is intentionally dead; the loader falls through to the second.
          urls: ['http://127.0.0.1:65534/dead.json', `${upstreamUrl}/single.json`],
        },
      ],
    },
    { cwd: ROOT, configPath: path.join(RUNTIME, 'sources.json') },
  );

  const logger = createLogger({ level: 'info', pretty: true });
  const metrics = new Metrics();
  const aggregator = await new Aggregator({ config, logger, metrics }).init();
  const result = await aggregator.runOnce({ reason: 'demo', force: true });
  if (!result.ok) {
    logger.error('演示构建失败', { error: result.error });
    process.exitCode = 1;
    upstream.close();
    return;
  }

  const server = createHubServer({ config, aggregator, logger, metrics });
  const address = await listen(server, { host: '127.0.0.1', port: PORT });
  const root = `http://127.0.0.1:${address.port}`;

  console.log('');
  console.log('  演示已启动（本地 mock 源，无外网请求）');
  console.log(`  状态页     ${root}/`);
  console.log(`  聚合配置   ${root}/tvbox.json`);
  console.log(`  多仓订阅   ${root}/multi.json`);
  console.log(`  站点数     ${result.status.totals.sites}`);
  console.log('  按 Ctrl+C 停止');
  console.log('');

  await new Promise((resolve) => {
    const stop = () => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      upstream.close();
      setTimeout(resolve, 3000).unref();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });

  await fs.rm(RUNTIME, { recursive: true, force: true });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
