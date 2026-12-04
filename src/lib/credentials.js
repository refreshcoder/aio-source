/**
 * Optional shared cloud-drive credentials.
 *
 * TVBox has no global cookie store: every Spider reads its own `ext`. The hub
 * can still share one credential file by exposing it at a secret URL and
 * rewriting the `token.json` reference inside trusted sources' `ext`.
 */
export function credentialPath(settings) {
  const credentials = settings?.credentials || {};
  const prefix = String(credentials.path || 'credential').replace(/^\/+|\/+$/g, '');
  const token = String(credentials.token || '').trim();
  return token ? `/${prefix}/${encodeURIComponent(token)}/token.json` : `/${prefix}/token.json`;
}

export function credentialUrl(settings, publicBase) {
  return `${String(publicBase).replace(/\/+$/, '')}${credentialPath(settings)}`;
}

/** Rewrite the first segment that points at a token.json file in an ext string. */
export function rewriteCredentialExt(ext, url) {
  if (typeof ext !== 'string' || !ext) return ext;
  const segments = ext.split('$$$');
  let changed = false;
  const next = segments.map((segment) => {
    const value = segment.trim();
    if (!value) return segment;
    if (!/token\.json(?:\?[^$]*)?$/i.test(value)) return segment;
    changed = true;
    return url;
  });
  return changed ? next.join('$$$') : ext;
}

export function rewriteConfigCredentials(config, url) {
  if (!config || !Array.isArray(config.sites)) return config;
  let changed = false;
  const sites = config.sites.map((site) => {
    if (!site || typeof site.ext !== 'string' || !/token\.json/i.test(site.ext)) return site;
    const ext = rewriteCredentialExt(site.ext, url);
    if (ext === site.ext) return site;
    changed = true;
    return { ...site, ext };
  });
  return changed ? { ...config, sites } : config;
}
