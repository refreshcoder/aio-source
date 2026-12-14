import fs from 'node:fs/promises';
import path from 'node:path';
import { buildCatalog } from './profiles.js';

/**
 * Artifacts used by the Netlify Functions deployment:
 * - stable static catalog for the console;
 * - runtime settings needed by /p (token rewrite + merge limits);
 * - static console/landing pages.
 *
 * This keeps the function bundle small: dynamic configs are fetched from the
 * same static site, not from an in-memory server or a writable filesystem.
 */
export async function writeServerlessArtifacts({
  config,
  status,
  profiles,
  tree,
  multi,
  publicBase,
}) {
  const distDir = config.distDir;
  const base = String(publicBase || '').replace(/\/+$/, '');
  await fs.mkdir(path.join(distDir, 'api'), { recursive: true });

  const catalog = buildCatalog({ multi, status, profiles, tree, base });
  const runtime = {
    schemaVersion: 1,
    localToken: config.settings.localToken || null,
    merge: {
      spiderStrategy: config.settings.spiderStrategy || 'compatible',
      maxSites: config.settings.maxSites || 800,
      maxParses: config.settings.maxParses || 40,
      maxLives: config.settings.maxLives || 120,
      homeSections: config.settings.homeSections || {},
    },
    publicBase: base,
    sources: Object.fromEntries(
      (config.sources || [])
        .filter((source) => source.enabled !== false)
        .map((source) => [
          source.id,
          {
            name: source.name,
            urls: source.urls,
            sourceTimeoutMs: config.settings.sourceTimeoutMs,
          },
        ]),
    ),
  };
  const redirects = [
    '/api/catalog /api/catalog.json 200',
    '/api/probe /.netlify/functions/probe 200!',
    '/api/refresh /.netlify/functions/refresh 200!',
    '/p/* /.netlify/functions/p 200!',
    '/console /console.html 200',
    '',
  ].join('\n');
  await Promise.all([
    fs.writeFile(path.join(distDir, 'api', 'catalog.json'), JSON.stringify(catalog)),
    fs.writeFile(path.join(distDir, 'api', 'runtime.json'), JSON.stringify(runtime)),
    fs.writeFile(path.join(distDir, '_redirects'), redirects),
    fs.copyFile(new URL('../web/console.html', import.meta.url), path.join(distDir, 'console.html')),
    fs.copyFile(new URL('../web/landing.html', import.meta.url), path.join(distDir, 'index.html')),
  ]);
  return { catalog, runtime };
}
