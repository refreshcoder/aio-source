#!/usr/bin/env node
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './lib/config.js';
import { createLogger, errorMessage } from './lib/log.js';
import { Metrics } from './lib/metrics.js';
import { Aggregator } from './lib/aggregate.js';
import { createHubServer, listen } from './lib/server.js';
import { createScheduler } from './lib/scheduler.js';
import { parseLooseJson } from './lib/loose-json.js';
import { describeConfig, extractUrlEntries, isMultiConfig, normalizeSingleConfig } from './lib/normalize.js';
import { fetchText } from './lib/fetcher.js';
import { discoverJuwanhezi } from './lib/discovery.js';
import { runSelfTest } from './lib/selftest.js';
import { decodeConfigBuffer } from './lib/decoder.js';
import { atomicWrite, formatMs, isHttpUrl, readJsonSafe, slugify } from './lib/util.js';
import { VERSION } from './version.js';

const execFileAsync = promisify(execFile);

const HELP = `tvbox-hub ${VERSION} — TVBox / 影视仓 高可用源聚合

用法：
  node src/cli.js <命令> [选项]

命令：
  serve       启动聚合服务（HTTP + 定时自更新），默认命令
  build       执行一次聚合并发布到 dist/
  check       在临时目录完整跑一次聚合，不污染 data/ 与 dist/
  validate    解析并校验单个配置（URL 或本地文件）
  discover    从公开页面发现新源（目前支持 juwanhezi）
  sources     查看已配置的源及最近状态
  init        生成 config/sources.json（从示例复制）
  doctor      环境与配置自检
  selftest    本地端到端自测（mock 源 + 临时服务，不访问外网）
  help        显示帮助

选项：
  --config <path>     配置文件路径（默认 config/sources.json）
  --port <n>          覆盖监听端口
  --host <addr>       覆盖监听地址；填 tailscale 自动使用 Tailscale IPv4
  --base-url <url>    覆盖 publicBaseUrl（生成多仓订阅时使用）
  --force             忽略熔断器，强制拉取
  --build             启动服务前先构建一次
  --json              以 JSON 输出结果（build）
  --verbose           调试日志
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }
  const command = args._[0] || 'serve';

  switch (command) {
    case 'serve':
      return serve(args);
    case 'build':
      return build(args);
    case 'check':
      return check(args);
    case 'validate':
      return validate(args);
    case 'discover':
      return discover(args);
    case 'sources':
      return sources(args);
    case 'init':
      return init(args);
    case 'doctor':
      return doctor(args);
    case 'selftest':
      return selftest();
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return;
    default:
      console.error(`未知命令：${command}\n`);
      console.log(HELP);
      process.exitCode = 2;
  }
}

async function selftest() {
  const result = await runSelfTest();
  for (const check of result.checks) {
    console.log(`${check.ok ? '✔' : '✖'} ${check.name}${check.detail ? `  ${check.detail}` : ''}`);
  }
  const passed = result.checks.filter((check) => check.ok).length;
  console.log(`\n${result.ok ? '自测通过' : '自测失败'}：${passed}/${result.checks.length}`);
  if (!result.ok) process.exitCode = 1;
}

async function bootstrap(args) {
  const config = await loadConfig({ file: args.config });
  if (args.port) config.settings.server.port = Number(args.port);
  if (args.host) config.settings.server.host = String(args.host);
  if (args['base-url']) config.settings.publicBaseUrl = String(args['base-url']).replace(/\/+$/, '');
  const logger = createLogger({
    level: args.verbose ? 'debug' : config.settings.logLevel,
    pretty: Boolean(process.stdout.isTTY),
  });
  const metrics = new Metrics();
  const aggregator = await new Aggregator({ config, logger, metrics }).init();
  return { config, logger, metrics, aggregator };
}

async function resolveTailscaleHost(logger) {
  try {
    const { stdout } = await execFileAsync('tailscale', ['ip', '-4'], { timeout: 5000 });
    const ip = String(stdout)
      .split(/\s+/)
      .map((value) => value.trim())
      .find((value) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value));
    if (!ip) throw new Error('tailscale ip -4 没有返回 IPv4 地址');
    logger.info('使用 Tailscale 地址监听', { host: ip });
    return ip;
  } catch (error) {
    throw new Error(`无法解析 Tailscale IPv4：${errorMessage(error)}（先运行 tailscale ip -4 检查）`);
  }
}

async function serve(args) {
  const { config, logger, metrics, aggregator } = await bootstrap(args);
  let { host, port } = config.settings.server;
  if (host === 'tailscale') {
    host = await resolveTailscaleHost(logger);
    config.settings.server.host = host;
  }

  const hasManifest = Boolean(await readJsonSafe(config.manifestPath, null));
  const hasTvbox = Boolean(await readJsonSafe(path.join(config.distDir, 'tvbox.json'), null));
  let startupOk = true;
  if (args.build || !hasManifest || !hasTvbox) {
    logger.info('启动前执行首次聚合');
    try {
      const result = await aggregator.runOnce({ reason: 'startup', force: Boolean(args.force) });
      startupOk = Boolean(result.ok);
      if (!startupOk) {
        logger.warn('首次聚合失败，服务仍会启动并在一分钟后重试', { error: result.error });
      }
    } catch (error) {
      startupOk = false;
      logger.warn('首次聚合异常，服务仍会启动并在一分钟后重试', { error: errorMessage(error) });
    }
  }

  const server = createHubServer({ config, aggregator, logger, metrics });
  const address = await listen(server, { host, port });
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  logger.info('服务已启动', {
    url: `http://${displayHost}:${address.port}/`,
    tvbox: `http://${displayHost}:${address.port}/tvbox.json`,
    multi: `http://${displayHost}:${address.port}/multi.json`,
    refreshMinutes: config.settings.refreshIntervalMinutes,
  });

  const scheduler = createScheduler({ aggregator, config, logger });
  scheduler.start(startupOk ? undefined : { delayMs: 60_000 });

  await new Promise((resolve) => {
    let closing = false;
    const shutdown = (signal) => {
      if (closing) return;
      closing = true;
      logger.info('收到退出信号，正在关闭', { signal });
      scheduler.stop();
      server.close(() => resolve());
      server.closeAllConnections?.();
      setTimeout(resolve, 5000).unref();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  });

  logger.info('已停止');
}

async function build(args) {
  const { config, logger, metrics, aggregator } = await bootstrap(args);
  const result = await aggregator.runOnce({ reason: 'cli', force: Boolean(args.force) });
  if (args.json) {
    console.log(JSON.stringify(result.status ?? result, null, 2));
  } else {
    printBuildSummary(result, config);
  }
  process.exitCode = result.ok ? 0 : 1;
}

async function check(args) {
  const { config, logger } = await bootstrap(args);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'tvboxhub-check-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const distDir = path.join(tmp, 'dist');
    const checkConfig = {
      ...config,
      dataDir,
      distDir,
      cacheDir: path.join(dataDir, 'cache'),
      statePath: path.join(dataDir, 'state.json'),
      manifestPath: path.join(distDir, 'manifest.json'),
      statusPath: path.join(distDir, 'status.json'),
    };
    const aggregator = await new Aggregator({
      config: checkConfig,
      logger: logger.child({ mode: 'check' }),
      metrics: new Metrics(),
    }).init();
    const result = await aggregator.runOnce({ reason: 'check', force: true });
    printBuildSummary(result, checkConfig);
    process.exitCode = result.ok ? 0 : 1;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

async function validate(args) {
  const target = args._[1];
  if (!target) throw new Error('用法：node src/cli.js validate <url|本地文件>');

  let text;
  let label = target;
  let buffer;
  if (isHttpUrl(target)) {
    const response = await fetchText(target, { timeoutMs: 15000, retries: 1 });
    text = response.text;
    buffer = response.buffer;
    label = response.finalUrl || target;
  } else {
    buffer = await fs.readFile(path.resolve(target));
    text = buffer.toString('utf8');
  }

  const raw = parseLooseJson(decodeConfigBuffer(buffer, text));
  const summary = describeConfig(raw);
  console.log(`配置类型：${summary.kind === 'multi' ? '多仓（urls）' : '单仓（sites）'}`);
  console.log(`站点 ${summary.sites} · 解析 ${summary.parses} · 直播 ${summary.lives} · 子配置 ${summary.urls}`);

  if (isMultiConfig(raw)) {
    const entries = extractUrlEntries(raw, isHttpUrl(label) ? label : 'http://localhost/');
    console.log(`\n子配置（${entries.length}）：`);
    for (const entry of entries.slice(0, 60)) console.log(`  - ${entry.name}  ${entry.url}`);
    if (entries.length > 60) console.log(`  ... 其余 ${entries.length - 60} 个`);
    return;
  }

  const normalized = normalizeSingleConfig(raw, {
    baseUrl: isHttpUrl(label) ? label : 'http://localhost/',
    settings: { maxSitesPerSource: 5000, maxParses: 500, maxLives: 500 },
  });
  console.log(`\n规范化后：站点 ${normalized.stats.sites} · 解析 ${normalized.stats.parses} · 直播 ${normalized.stats.lives}`);
  if (normalized.config.spider) console.log(`spider：${normalized.config.spider}`);
  if (normalized.warnings.length > 0) {
    console.log(`\n警告（${normalized.warnings.length}）：`);
    for (const warning of normalized.warnings.slice(0, 30)) console.log(`  ! ${warning}`);
  }
}

async function discover(args) {
  const provider = args._[1] || 'juwanhezi';
  if (provider !== 'juwanhezi') {
    throw new Error(`不支持的发现源：${provider}（目前仅支持 juwanhezi）`);
  }

  console.log('正在读取 juwanhezi jsonlist…');
  const discovered = await discoverJuwanhezi({
    timeoutMs: Number(args.timeout || 15000),
  });
  const limit = Number(args.limit || 0);
  const rows = limit > 0 ? discovered.slice(0, limit) : discovered;
  if (rows.length === 0) {
    console.log('没有发现可用条目');
    return;
  }

  console.log(`发现 ${discovered.length} 个唯一地址${limit > 0 ? `，显示前 ${rows.length} 个` : ''}：\n`);
  const width = Math.min(26, Math.max(...rows.map((row) => [...row.name].length), 4));
  for (const row of rows) {
    const status = row.status === '0' ? 'OK ' : 'ERR';
    console.log(
      `${status} ${String(row.speed).padStart(5)}ms ${row.type.padEnd(5)} ${row.name.padEnd(width)} ${row.url}`,
    );
  }

  if (!args.write) {
    console.log('\n提示：加 --write 可把新地址写入 config/sources.json（不会覆盖已有 URL）。');
    return;
  }

  const configPath = path.resolve(args.config || 'config/sources.json');
  const raw = parseLooseJson(await fs.readFile(configPath, 'utf8'));
  if (!Array.isArray(raw.sources)) throw new Error('配置文件缺少 sources 数组');
  const existingUrls = new Set();
  const existingIds = new Set();
  for (const source of raw.sources) {
    if (source.id) existingIds.add(source.id);
    for (const url of source.urls || []) existingUrls.add(url);
    if (source.url) existingUrls.add(source.url);
  }

  let added = 0;
  for (const row of rows) {
    if (existingUrls.has(row.url)) continue;
    let id = `jwh-${slugify(row.name, 'source')}`.slice(0, 44);
    let suffix = 2;
    while (existingIds.has(id)) {
      id = `${id.replace(/-\d+$/, '')}-${suffix}`;
      suffix += 1;
    }
    existingIds.add(id);
    existingUrls.add(row.url);
    raw.sources.push({
      id,
      name: row.name,
      priority: 10,
      enabled: row.status === '0',
      tags: ['juwanhezi', row.type === 'many' ? '多仓' : '单仓'],
      urls: [row.url],
      note: `聚玩盒子 · ${row.time || '未知时间'} · ${row.speed}ms`,
    });
    added += 1;
  }

  await atomicWrite(configPath, `${JSON.stringify(raw, null, 2)}\n`);
  console.log(`\n已写入 ${configPath}：新增 ${added} 个源，跳过 ${rows.length - added} 个已存在地址。`);
  console.log('建议先运行：node src/cli.js check');
}

async function sources(args) {
  const config = await loadConfig({ file: args.config });
  const state = (await readJsonSafe(config.statePath, null)) || { sources: {} };
  const rows = config.sources.map((source) => {
    const item = state.sources?.[source.id] || {};
    return {
      id: source.id,
      name: source.name,
      enabled: source.enabled,
      priority: source.priority,
      status: item.status || 'unknown',
      sites: item.sites || 0,
      latencyMs: item.latencyMs ?? null,
      lastSuccessAt: item.lastSuccessAt || null,
      error: item.error || null,
    };
  });
  printSourceTable(rows);
}

async function init(args) {
  const target = path.resolve(args.config || 'config/sources.json');
  const example = path.resolve('config/sources.example.json');
  try {
    await fs.access(target);
    console.log(`已存在，未覆盖：${target}`);
    return;
  } catch {
    // continue
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(example, target);
  console.log(`已生成：${target}`);
  console.log('请编辑该文件填入你的源地址，然后运行：node src/cli.js check');
}

async function doctor(args) {
  const checks = [];
  const add = (ok, label, detail = '') => checks.push({ ok, label, detail });

  const [major, minor] = process.versions.node.split('.').map(Number);
  add(major > 20 || (major === 20 && minor >= 11), `Node.js ${process.version}`, '需要 >= 20.11');

  let config;
  try {
    config = await loadConfig({ file: args.config });
    add(true, '配置文件可解析', config.configPath);
    add(config.sources.some((source) => source.enabled), `启用源 ${config.sources.filter((s) => s.enabled).length} 个`);
  } catch (error) {
    add(false, '配置文件校验', errorMessage(error));
  }

  if (config) {
    for (const [label, dir] of [
      ['data 目录可写', config.dataDir],
      ['dist 目录可写', config.distDir],
    ]) {
      try {
        await fs.mkdir(dir, { recursive: true });
        const probe = path.join(dir, `.doctor-${process.pid}`);
        await fs.writeFile(probe, 'ok');
        await fs.rm(probe, { force: true });
        add(true, label, dir);
      } catch (error) {
        add(false, label, errorMessage(error));
      }
    }

    const manifest = await readJsonSafe(config.manifestPath, null);
    add(Boolean(manifest), '已有发布产物', manifest ? `build ${manifest.buildId} · ${manifest.totals?.sites || 0} 站点` : '尚未构建');
    add(true, '管理令牌', config.settings.server.adminToken ? '已配置' : '未配置（/api/refresh 默认禁用，属于安全默认值）');
    add(true, 'publicBaseUrl', config.settings.publicBaseUrl || '未配置（按请求 Host 动态生成多仓地址）');
  }

  for (const check of checks) {
    console.log(`${check.ok ? '✔' : '✖'} ${check.label}${check.detail ? ` — ${check.detail}` : ''}`);
  }
  if (checks.some((check) => !check.ok)) process.exitCode = 1;
}

function printBuildSummary(result, config) {
  const status = result.status;
  if (!status) {
    console.log(`✖ ${result.error || '聚合失败'}`);
    return;
  }
  const totals = status.totals || {};
  const icon = status.ok ? '✔' : '✖';
  console.log(
    `${icon} ${status.ok ? '聚合完成' : '聚合失败'}  站点 ${totals.sites ?? 0} · 源 ${totals.sources ?? 0} ` +
      `(healthy ${totals.healthy ?? 0} / degraded ${totals.degraded ?? 0} / failed ${totals.failed ?? 0}) · 用时 ${formatMs(status.durationMs)}`,
  );
  if (status.buildId) console.log(`  构建 ${status.buildId} · 生成于 ${status.generatedAt}`);
  if (status.totals?.excludedBySpider) {
    console.log(`  因 spider 不兼容排除 ${status.totals.excludedBySpider} 个站点（可用 /multi.json 按源切换）`);
  }
  if (status.totals?.duplicatesDropped) {
    console.log(`  去重 ${status.totals.duplicatesDropped} 个站点`);
  }
  if (status.error) console.log(`  错误：${status.error}`);
  if (status.ok) console.log(`  产物：${path.join(config.distDir, 'tvbox.json')}`);
  console.log('');
  printSourceTable(status.sources || []);
}

function printSourceTable(rows) {
  if (rows.length === 0) {
    console.log('（无源）');
    return;
  }
  const header = ['状态', 'ID', '名称', '站点', '耗时', '最近成功', '错误'];
  const body = rows.map((row) => [
    statusLabel(row.status, row.enabled),
    row.id,
    row.name,
    String(row.sites ?? 0),
    row.latencyMs === null || row.latencyMs === undefined ? '-' : formatMs(row.latencyMs),
    row.lastSuccessAt ? row.lastSuccessAt.replace('T', ' ').slice(0, 19) : '-',
    truncate(row.error || '', 48),
  ]);
  const widths = header.map((title, index) => Math.max(displayWidth(title), ...body.map((line) => displayWidth(line[index]))));
  const render = (line) => line.map((cell, index) => pad(cell, widths[index])).join('  ');
  console.log(render(header));
  console.log(widths.map((width) => '─'.repeat(width)).join('  '));
  for (const line of body) console.log(render(line));
}

function statusLabel(status, enabled) {
  if (enabled === false) return '停用';
  if (status === 'healthy') return '✔ 正常';
  if (status === 'degraded') return '△ 降级';
  if (status === 'failed') return '✖ 失败';
  return '· 未知';
}

function truncate(value, max) {
  const text = String(value ?? '');
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function displayWidth(value) {
  return [...String(value ?? '')].reduce((width, char) => width + (char.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
}

function pad(value, width) {
  const text = String(value ?? '');
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)));
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith('--')) {
      const [key, inline] = token.slice(2).split('=');
      if (inline !== undefined) args[key] = inline;
      else if (argv[index + 1] && !argv[index + 1].startsWith('--')) args[key] = argv[(index += 1)];
      else args[key] = true;
    } else if (token === '-h') {
      args.help = true;
    } else {
      args._.push(token);
    }
  }
  return args;
}

main().catch((error) => {
  console.error(`✖ ${errorMessage(error)}`);
  if (process.env.DEBUG) console.error(error.stack);
  process.exitCode = 1;
});
