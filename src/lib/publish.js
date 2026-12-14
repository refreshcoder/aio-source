import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  atomicWrite,
  ensureDir,
  hashObject,
  nowIso,
  readFileIfExists,
  readJsonSafe,
  sha256,
  shortHash,
  slugify,
} from './util.js';
import { VERSION } from '../version.js';
import { credentialUrl, rewriteConfigCredentials } from './credentials.js';
import { buildProfiles } from './profiles.js';
import { writeServerlessArtifacts } from './serverless.js';

const MANIFEST_SCHEMA = 1;

/**
 * Publish a build to `dist/` atomically per file.
 *
 * The content hash decides whether this is a real new build. When upstream
 * content did not change, buildId / generatedAt / tvbox.json stay byte
 * identical, which keeps git-based publishing quiet and clients' ETags stable.
 */
export async function publishArtifacts({ config, aggregate, sourceParts, sourceTrees, status, logger }) {
  const settings = config.settings;
  const distDir = config.distDir;
  await ensureDir(distDir);

  const previous = await readJsonSafe(config.manifestPath, null);
  const contentHash = aggregate.meta.contentHash;
  const publicBase = (settings.publicBaseUrl || `http://127.0.0.1:${settings.server.port}`).replace(/\/+$/, '');
  const credentialLink = settings.credentials?.enabled
    ? credentialUrl(settings, publicBase)
    : null;
  let hubJar = null;
  try {
    hubJar = await fs.readFile(path.join(config.root, 'spider', 'hub.jar'));
  } catch {
    // Optional artifact.
  }
  const hubJarVersion = hubJar ? sha256(hubJar).slice(0, 8) : '';

  const selectedId = aggregate.meta?.selected?.sourceId;
  const selectedEntry = selectedId ? sourceParts?.[selectedId] : null;
  const selectedBase = settings.localToken?.enabled
    ? rewriteConfigCredentials(aggregate.config, settings.localToken.url)
    : credentialLink && selectedEntry?.allowCredentials
      ? rewriteConfigCredentials(aggregate.config, credentialLink)
      : aggregate.config;
  const selectedConfig = applyConfigCenter(selectedBase, settings, publicBase, hubJarVersion);
  const configCenter = configCenterDescriptor(settings, publicBase, hubJarVersion);

  // The published document also embeds _meta (source staleness, summaries).
  // Hash the full payload so buildId/index/history always match tvbox.json.
  const payloadHash = hashObject({
    config: aggregate.config,
    meta: aggregate.meta,
    credentials: credentialLink || '',
    configCenter: configCenter || '',
    localToken: settings.localToken?.enabled ? settings.localToken : null,
  });
  const changed = !previous || (previous.payloadHash || previous.contentHash) !== payloadHash;
  const buildId = changed
    ? shortHash(`${payloadHash}:${Date.now()}`, 10)
    : previous.buildId || shortHash(payloadHash, 10);
  const generatedAt = changed ? nowIso() : previous.generatedAt || nowIso();
  const checkedAt = nowIso();

  const meta = { ...aggregate.meta, buildId, generatedAt, payloadHash };
  const tvboxDoc = { ...selectedConfig, _meta: meta };
  const tvboxBody = JSON.stringify(tvboxDoc);
  const tvboxPretty = `${JSON.stringify(tvboxDoc, null, 2)}\n`;

  // A lightweight config that only contains the sites referenced by
  // `tvboxDesktop.home.sections`. Useful as a dedicated "主页接口".
  const homeSections = Array.isArray(selectedConfig.tvboxDesktop?.home?.sections)
    ? selectedConfig.tvboxDesktop.home.sections
    : [];
  const homeKeys = new Set(homeSections.map((section) => section.site));
  const homeSites = homeKeys.size > 0
    ? selectedConfig.sites.filter((site) => homeKeys.has(site.key))
    : selectedConfig.sites.slice(0, Math.max(1, settings.homeSections?.max || 6));
  const homeDoc = {
    ...selectedConfig,
    sites: homeSites,
    tvboxDesktop: {
      ...(selectedConfig.tvboxDesktop || {}),
      home: { ...(selectedConfig.tvboxDesktop?.home || {}), sections: homeSections },
    },
    _meta: { ...meta, scope: 'home', homeSections: homeSections.length },
  };

  const finalStatus = {
    ...status,
    ok: status.ok !== false,
    mode: aggregate.meta.mode || settings.aggregationMode,
    buildId,
    generatedAt,
    checkedAt,
    contentHash,
    payloadHash,
    artifacts: {
      tvbox: '/tvbox.json',
      tvboxPretty: '/tvbox.pretty.json',
      multi: '/multi.json',
      manifest: '/manifest.json',
      status: '/status.json',
      badge: '/badge.json',
      tree: '/tree.json',
      home: '/home.json',
      profiles: '/profiles/index.json',
      hubJar: '/hub.jar',
    },
  };

  const badge = buildBadge(finalStatus);
  const artifacts = [];
  const add = (file, body, { gzip = false } = {}) => {
    artifacts.push({ file, body, gzip });
  };

  const sourceById = new Map((finalStatus.sources || []).map((row) => [row.id, row]));
  const leafEntries = [];

  // Children first: multi.json must never point at a file that does not exist yet.
  for (const [sourceId, entry] of Object.entries(sourceParts || {})) {
    const parts = Array.isArray(entry) ? entry : entry?.parts;
    const kind = Array.isArray(entry) ? (parts.length > 1 ? 'multi' : 'single') : entry?.kind;
    if (!Array.isArray(parts) || parts.length === 0) continue;
    const source = sourceById.get(sourceId) || { id: sourceId, name: sourceId, priority: 0 };
    const allowCredentials = entry?.allowCredentials === true;
    const renderConfig = (value) => {
      const rewritten = settings.localToken?.enabled
        ? rewriteConfigCredentials(value, settings.localToken.url)
        : credentialLink && allowCredentials
          ? rewriteConfigCredentials(value, credentialLink)
          : value;
      return JSON.stringify(applyConfigCenter(rewritten, settings, publicBase, hubJarVersion));
    };
    if (kind !== 'multi' && parts.length === 1) {
      const url = `${publicBase}/sources/${sourceId}.json`;
      add(`sources/${sourceId}.json`, renderConfig(parts[0].config), { gzip: true });
      leafEntries.push({
        sourceId,
        sourceName: source.name,
        priority: source.priority || 0,
        tags: source.tags || [],
        note: source.note || '',
        partName: parts[0].name,
        sites: parts[0].config.sites.length,
        url,
      });
      continue;
    }
    const urls = [];
    parts.forEach((part, index) => {
      const slug = `${slugify(part.name, 'part')}-${index + 1}-${shortHash(part.name || String(index), 4)}`;
      const url = `${publicBase}/sources/${sourceId}/${slug}.json`;
      urls.push({ name: part.name, url });
      add(`sources/${sourceId}/${slug}.json`, renderConfig(part.config), { gzip: true });
      leafEntries.push({
        sourceId,
        sourceName: source.name,
        priority: source.priority || 0,
        tags: source.tags || [],
        note: source.note || '',
        partName: part.name,
        sites: part.config.sites.length,
        url,
      });
    });
    add(`sources/${sourceId}.json`, JSON.stringify({ urls }), { gzip: true });
  }

  const multi = buildMulti({
    aggregate,
    status: finalStatus,
    publicBase,
    leafEntries,
    multiMode: settings.multiMode,
  });
  const treeDoc = {
    schemaVersion: 1,
    mode: finalStatus.mode,
    buildId,
    generatedAt,
    checkedAt,
    totals: finalStatus.totals,
    selected: finalStatus.selected || null,
    spider: finalStatus.spider,
    sources: finalStatus.sources.map((row) => ({
      ...row,
      tree: sourceTrees?.[row.id] || null,
    })),
  };

  const profiles = buildProfiles({
    publicBase,
    leafEntries: leafEntries.map((leaf) => ({
      ...leaf,
      latencyMs: sourceById.get(leaf.sourceId)?.latencyMs ?? null,
    })),
    status: finalStatus,
  });
  for (const [id, doc] of Object.entries(profiles.docs)) {
    add(`profiles/${id}.json`, JSON.stringify(doc), { gzip: true });
  }
  add('profiles/index.json', JSON.stringify(profiles.index), { gzip: true });

  // Experimental WebView shell for the in-TVBox config center.
  if (hubJar) {
    add('hub.jar', hubJar);
    if (hubJarVersion) add(`hub-${hubJarVersion}.jar`, hubJar);
  }

  add('multi.json', JSON.stringify(multi), { gzip: true });
  add('tree.json', JSON.stringify(treeDoc), { gzip: true });
  add('home.json', JSON.stringify(homeDoc), { gzip: true });
  add('tvbox.json', tvboxBody, { gzip: true });
  add('tvbox.pretty.json', tvboxPretty, { gzip: true });
  add('status.json', JSON.stringify(finalStatus), { gzip: true });
  add('badge.json', JSON.stringify(badge), { gzip: true });
  add('.nojekyll', '');

  if (changed) {
    add(`index/${buildId}.json`, tvboxBody);
    if (settings.historyKeep > 0) {
      add(`history/${historyStamp(generatedAt)}-${buildId}.json`, tvboxBody);
    }
  }

  const files = {};
  for (const artifact of artifacts) {
    const target = path.join(distDir, artifact.file);
    await writeIfChanged(target, artifact.body);
    files[artifact.file] = { sha256: sha256(artifact.body), bytes: Buffer.byteLength(artifact.body) };
    if (artifact.gzip && Buffer.byteLength(artifact.body) > 512) {
      await writeGzip(target, artifact.body);
    } else {
      // A previously large file may have shrunk below the gzip threshold.
      await fs.rm(`${target}.gz`, { force: true }).catch(() => {});
    }
  }

  const manifest = {
    schemaVersion: MANIFEST_SCHEMA,
    generator: 'tvbox-hub',
    version: VERSION,
    buildId,
    generatedAt,
    contentHash,
    payloadHash,
    changed,
    mode: finalStatus.mode,
    selected: finalStatus.selected || null,
    totals: finalStatus.totals,
    spider: finalStatus.spider,
    files,
    sources: finalStatus.sources.map((source) => ({
      id: source.id,
      name: source.name,
      enabled: source.enabled,
      status: source.status,
      sites: source.sites,
      parts: source.parts,
    })),
  };

  await atomicWrite(config.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  if (settings.historyKeep > 0) {
    await pruneDir(path.join(distDir, 'history'), settings.historyKeep);
  }
  await pruneDir(path.join(distDir, 'index'), Math.max(settings.historyKeep * 2, 20));

  await writeServerlessArtifacts({
    config,
    status: finalStatus,
    profiles: profiles.index,
    tree: treeDoc,
    multi,
    publicBase,
  });

  logger.info('已发布聚合配置', {
    buildId,
    changed,
    sites: finalStatus.totals.sites,
    sources: finalStatus.totals.sources,
    healthy: finalStatus.totals.healthy,
    excludedBySpider: finalStatus.totals.excludedBySpider,
    durationMs: finalStatus.durationMs,
  });

  return { status: finalStatus, manifest, changed, buildId };
}

/** Write only status.json, keeping the last good tvbox.json untouched. */
export async function publishFailure({ config, status, logger }) {
  await ensureDir(config.distDir);
  const previous = await readJsonSafe(config.manifestPath, null);
  const doc = {
    ...status,
    ok: false,
    buildId: previous?.buildId || null,
    generatedAt: previous?.generatedAt || null,
    checkedAt: nowIso(),
  };
  const body = JSON.stringify(doc);
  await atomicWrite(config.statusPath, body);
  // Keep compressed static deployments honest as well.
  await atomicWrite(`${config.statusPath}.gz`, zlib.gzipSync(Buffer.from(body), { level: 9 }));
  const badge = { schemaVersion: 1, label: 'TVBox 源', message: '聚合失败', color: 'red' };
  await atomicWrite(path.join(config.distDir, 'badge.json'), JSON.stringify(badge));
  await fs.rm(path.join(config.distDir, 'badge.json.gz'), { force: true }).catch(() => {});
  logger.error('聚合失败，继续提供上一版配置', {
    error: status.error,
    buildId: doc.buildId,
    lastGeneratedAt: doc.generatedAt,
  });
  return doc;
}

function configCenterDescriptor(settings, publicBase, hubJarVersion = '') {
  if (!settings.configCenter?.enabled) return null;
  const jar = settings.configCenter.jar
    ? settings.configCenter.jar
    : hubJarVersion
      ? `${publicBase}/hub-${hubJarVersion}.jar`
      : `${publicBase}/hub.jar`;
  const url =
    settings.configCenter.url ||
    (settings.localToken?.enabled
      ? settings.localToken.configUrl
      : settings.credentials?.enabled && settings.credentials.token
        ? `${publicBase}/config/${settings.credentials.token}`
        : '');
  if (!jar || !url) return null;
  return {
    key: 'hub-config',
    name: settings.configCenter.name || '⚙ 聚合配置中心',
    type: 3,
    api: 'csp_Hub',
    jar,
    ext: url,
    categories: ['网盘配置', '使用说明'],
    searchable: 0,
    quickSearch: 0,
    changeable: 0,
    filterable: 0,
  };
}

function applyConfigCenter(config, settings, publicBase, hubJarVersion = '') {
  const site = configCenterDescriptor(settings, publicBase, hubJarVersion);
  if (!site) return config;
  if ((config.sites || []).some((item) => item.key === site.key)) return config;
  const sites = [...(config.sites || [])];
  sites.splice(Math.min(1, sites.length), 0, site);
  return { ...config, sites };
}

function buildMulti({ aggregate, status, publicBase, leafEntries, multiMode }) {
  const mode = aggregate.meta.mode || 'merged';
  const urls = [
    { name: mode === 'single' ? '当前单仓（推荐）' : '聚合全部', url: `${publicBase}/tvbox.json` },
  ];
  const seen = new Set(urls.map((item) => item.url));

  if (multiMode === 'sources') {
    for (const source of status.sources) {
      if (!source.enabled || !source.parts || source.parts === 0) continue;
      const url = `${publicBase}/sources/${source.id}.json`;
      if (seen.has(url)) continue;
      seen.add(url);
      urls.push({ name: source.name, url });
    }
  } else {
    const leaves = [...(leafEntries || [])].sort(
      (a, b) =>
        b.priority - a.priority ||
        a.sourceName.localeCompare(b.sourceName, 'zh-CN') ||
        a.partName.localeCompare(b.partName, 'zh-CN'),
    );
    for (const leaf of leaves) {
      if (seen.has(leaf.url)) continue;
      seen.add(leaf.url);
      const name =
        leaf.partName && leaf.partName !== leaf.sourceName
          ? `${leaf.sourceName} · ${leaf.partName}`
          : leaf.sourceName;
      urls.push({ name, url: leaf.url });
    }
  }

  const multi = { urls };
  if (Array.isArray(aggregate.config.lives) && aggregate.config.lives.length > 0) {
    multi.lives = aggregate.config.lives;
  }
  return multi;
}

function buildBadge(status) {
  const healthy = Number(status.totals?.healthy || 0);
  const total = Number(status.totals?.sources || 0);
  if (!status.ok) {
    return { schemaVersion: 1, label: 'TVBox 源', message: '聚合失败', color: 'red' };
  }
  return {
    schemaVersion: 1,
    label: 'TVBox 源',
    message: `${healthy}/${total} 可用 · ${status.totals?.sites ?? 0} 站点`,
    color: total > 0 && healthy === total ? 'brightgreen' : healthy > 0 ? 'green' : 'orange',
  };
}

async function writeIfChanged(file, body) {
  const existing = await readFileIfExists(file);
  if (existing === body) return false;
  await atomicWrite(file, body);
  return true;
}

async function writeGzip(file, body) {
  const gzPath = `${file}.gz`;
  const compressed = zlib.gzipSync(Buffer.from(body), { level: 9 });
  try {
    const existing = await fs.readFile(gzPath);
    if (existing.equals(compressed)) return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await atomicWrite(gzPath, compressed);
}

async function pruneDir(dir, keep) {
  if (!Number.isInteger(keep) || keep < 0) return;
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const files = entries.filter((name) => name.endsWith('.json'));
  if (files.length <= keep) return;
  const stamped = await Promise.all(
    files.map(async (name) => ({
      name,
      mtime: (await fs.stat(path.join(dir, name))).mtimeMs,
    })),
  );
  stamped.sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
  await Promise.all(stamped.slice(0, stamped.length - keep).map((item) => fs.rm(path.join(dir, item.name), { force: true })));
}

function historyStamp(iso) {
  return iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}
