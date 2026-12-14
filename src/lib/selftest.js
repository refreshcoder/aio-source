import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildConfig } from './config.js';
import { createLogger } from './log.js';
import { Metrics } from './metrics.js';
import { Aggregator } from './aggregate.js';
import { createHubServer, listen } from './server.js';
import { encodeSelection } from './profiles.js';

const PLACEHOLDER = 'http://127.0.0.1:15978/token.json';

/**
 * End-to-end self test with local mock sources and a local HTTP server.
 * No external network, no real credentials, no writes outside a temp dir.
 */
export async function runSelfTest() {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: Boolean(ok), detail });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tvboxhub-selftest-'));
  const logger = createLogger({ level: 'silent', pretty: false });
  let upstream;
  let server;
  try {
    const fixture = createUpstream();
    upstream = await startUpstream(fixture.routes);
    await fs.mkdir(path.join(tmp, 'spider'), { recursive: true });
    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    await fs.copyFile(
      path.join(projectRoot, 'spider', 'hub.jar'),
      path.join(tmp, 'spider', 'hub.jar'),
    );

    const config = buildConfig(
      {
        settings: {
          publishDir: 'dist',
          dataDir: 'data',
          concurrency: 2,
          childConcurrency: 2,
          fetchTimeoutMs: 3000,
          sourceTimeoutMs: 10000,
          allowPrivateHosts: true,
          publicBaseUrl: '',
          aggregationMode: 'single',
          multiMode: 'leaves',
          localToken: {
            enabled: true,
            url: PLACEHOLDER,
            configUrl: 'http://127.0.0.1:15978/config',
          },
          configCenter: { enabled: true, name: '⚙ 聚合配置中心', jar: '', url: '' },
          homeSections: { enabled: true, max: 6 },
        },
        sources: [
          { id: 'a', name: '源A', priority: 2, urls: [`${upstream.url}/a.json`] },
          { id: 'b', name: '源B', priority: 1, urls: [`${upstream.url}/b.json`] },
        ],
      },
      { cwd: tmp, configPath: path.join(tmp, 'config', 'sources.json') },
    );

    const metrics = new Metrics();
    const aggregator = await new Aggregator({ config, logger, metrics }).init();
    const build = await aggregator.runOnce({ reason: 'selftest', force: true });
    add('构建完成', build.ok, build.error || `${build.status?.totals?.sites ?? 0} 站点`);
    const serverlessCatalog = await readJsonIfExists(path.join(tmp, 'dist', 'api', 'catalog.json'));
    const serverlessRuntime = await readJsonIfExists(path.join(tmp, 'dist', 'api', 'runtime.json'));
    const serverlessConsole = await readFileIfExists(path.join(tmp, 'dist', 'console.html'));
    const serverlessRedirects = await readFileIfExists(path.join(tmp, 'dist', '_redirects'));
    add('serverless catalog', Array.isArray(serverlessCatalog?.entries) && serverlessCatalog.entries.length > 0);
    add('serverless runtime', Boolean(serverlessRuntime?.publicBase !== undefined));
    add('serverless console/redirects', Boolean(serverlessConsole && serverlessRedirects?.includes('/.netlify/functions/p')));

    server = createHubServer({ config, aggregator, logger, metrics });
    const address = await listen(server, { host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${address.port}`;
    const get = async (pathname) => {
      const response = await fetch(base + pathname, { cache: 'no-store' });
      const text = await response.text();
      return { response, text, json: () => JSON.parse(text) };
    };
    const getBinary = async (pathname) => {
      const response = await fetch(base + pathname, { cache: 'no-store' });
      return { response, buffer: Buffer.from(await response.arrayBuffer()) };
    };

    const health = await get('/healthz');
    add('/healthz', health.response.status === 200);

    const tvbox = await get('/tvbox.json');
    const tvboxJson = tvbox.json();
    const tvboxCenter = tvboxJson.sites?.find((site) => site.key === 'hub-config');
    const tvboxCloud = tvboxJson.sites?.find((site) => site.key === 'a-cloud');
    add('/tvbox.json 单仓结构', Array.isArray(tvboxJson.sites) && !tvboxJson.urls);
    add('配置中心线路', Boolean(tvboxCenter?.api === 'csp_Hub'));
    add('token 重写到本地', String(tvboxCloud?.ext || '').startsWith('http://127.0.0.1:15978/token.json'));

    const source = await get('/sources/a.json');
    const sourceJson = source.json();
    add('/sources/a.json 含配置中心', sourceJson.sites?.some((site) => site.key === 'hub-config'));

    const multi = await get('/multi.json');
    const multiJson = multi.json();
    add('/multi.json 多仓列表', Array.isArray(multiJson.urls) && multiJson.urls.length >= 2);

    const catalog = await get('/api/catalog');
    const catalogJson = catalog.json();
    const ids = catalogJson.entries.filter((entry) => entry.selectable).slice(0, 2).map((entry) => entry.id);
    add('/api/catalog 可选叶子', ids.length === 2);

    const mergedToken = encodeSelection({ mode: 'merged', ids });
    const merged = await get(`/p/${mergedToken}/tvbox.json`);
    const mergedJson = merged.json();
    add('/p merged 单仓结构', Array.isArray(mergedJson.sites) && !mergedJson.urls);
    add('/p merged 元数据', mergedJson._meta?.mode === 'merged' && mergedJson._meta?.sources === 2);

    const mergedHome = await get(`/p/${mergedToken}/home.json`);
    const mergedHomeJson = mergedHome.json();
    add('/p merged home', mergedHomeJson._meta?.scope === 'home' && Array.isArray(mergedHomeJson.sites));

    const multiToken = encodeSelection({ mode: 'multi', ids });
    const multiSelection = await get(`/p/${multiToken}/tvbox.json`);
    const multiSelectionJson = multiSelection.json();
    add('/p multi 多仓结构', Array.isArray(multiSelectionJson.urls) && !multiSelectionJson.sites);

    const hubJar = await getBinary('/hub.jar');
    add('/hub.jar 可下载', hubJar.response.status === 200 && hubJar.buffer.length > 1000);
    const dex = extractZipEntry(hubJar.buffer, 'classes.dex');
    add('/hub.jar 含 classes.dex', Boolean(dex));
    add('/hub.jar 含 Android 自检', Boolean(dex?.includes(Buffer.from('/api/selftest'))));

    const consolePage = await get('/console');
    add('/console 页面', consolePage.response.status === 200);
    add('/console 合并模式', consolePage.text.includes('合并单仓') && consolePage.text.includes('复制主页接口'));

    return { ok: checks.every((check) => check.ok), checks, base };
  } finally {
    if (server) {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    }
    await upstream?.close();
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

function createUpstream() {
  const site = (id, cloud) => ({
    key: `${id}-${cloud ? 'cloud' : 'plain'}`,
    name: cloud ? `${id} 网盘` : `${id} 普通`,
    type: cloud ? 3 : 1,
    api: cloud ? 'csp_Quark' : `https://example.com/${id}.xml`,
    ...(cloud ? { ext: './lib/token.json$$$https://example.com' } : {}),
  });
  return {
    routes: {
      '/a.json': { body: { sites: [site('a', true), site('a', false)], lives: [] } },
      '/b.json': { body: { sites: [site('b', true), site('b', false)], lives: [] } },
    },
  };
}

function extractZipEntry(zip, name) {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) return null;
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > zip.length || zip.readUInt32LE(offset) !== 0x02014b50) return null;
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const entryName = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (entryName === name) {
      const localNameLength = zip.readUInt16LE(localOffset + 26);
      const localExtraLength = zip.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const data = zip.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return data;
      if (method === 8) return zlib.inflateRawSync(data);
      return null;
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

async function readJsonIfExists(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function readFileIfExists(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

async function startUpstream(routes) {
  const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    const route = routes[pathname];
    if (!route) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const body = typeof route.body === 'string' ? route.body : JSON.stringify(route.body);
    res.writeHead(route.status || 200, { 'content-type': 'application/json' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}
