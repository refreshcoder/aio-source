import { escapePromLabel } from './util.js';

/**
 * Minimal Prometheus text-format registry. No dependency, no cardinality
 * explosion: labels are limited to what the config declares.
 */
export class Metrics {
  constructor() {
    this.series = new Map();
    this.types = new Map();
    this.createdAt = Date.now();
  }

  set(name, labels = {}, value = 0) {
    this.#write(name, 'gauge', labels, value);
  }

  inc(name, labels = {}, delta = 1) {
    const key = seriesKey(name, labels);
    const existing = this.series.get(key);
    const next = (existing ? existing.value : 0) + Number(delta || 0);
    this.#write(name, 'counter', labels, next);
  }

  #write(name, type, labels, value) {
    const numeric = Number(value);
    this.types.set(name, type);
    this.series.set(seriesKey(name, labels), {
      name,
      labels: normalizeLabels(labels),
      value: Number.isFinite(numeric) ? numeric : 0,
    });
  }

  render() {
    const lines = [];
    const names = [...this.types.keys()].sort();
    for (const name of names) {
      const rows = [...this.series.values()]
        .filter((row) => row.name === name)
        .sort((a, b) => labelsKey(a.labels).localeCompare(labelsKey(b.labels)));
      if (rows.length === 0) continue;
      lines.push(`# TYPE ${name} ${this.types.get(name)}`);
      for (const row of rows) {
        lines.push(`${name}${formatLabels(row.labels)} ${formatValue(row.value)}`);
      }
    }
    lines.push(`# TYPE tvboxhub_metrics_created_timestamp_seconds gauge`);
    lines.push(`tvboxhub_metrics_created_timestamp_seconds ${Math.floor(this.createdAt / 1000)}`);
    return `${lines.join('\n')}\n`;
  }
}

function normalizeLabels(labels) {
  const out = {};
  for (const [key, value] of Object.entries(labels || {})) {
    if (value === undefined || value === null) continue;
    out[key] = String(value);
  }
  return out;
}

function seriesKey(name, labels) {
  return `${name}|${labelsKey(normalizeLabels(labels))}`;
}

function labelsKey(labels) {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key]}`)
    .join(',');
}

function formatLabels(labels) {
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return '';
  return `{${entries.map(([key, value]) => `${key}="${escapePromLabel(value)}"`).join(',')}}`;
}

function formatValue(value) {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

/**
 * Project a published status document onto gauges. Called after every build
 * and on /metrics scrapes so a restarted process still exposes source health
 * before its first rebuild.
 */
export function setStatusGauges(metrics, status) {
  if (!status) return;
  const totals = status.totals || {};
  metrics.set('tvboxhub_up', {}, status.ok ? 1 : 0);
  metrics.set('tvboxhub_status_ok', {}, status.ok ? 1 : 0);
  metrics.set('tvboxhub_build_info', { version: status.version || 'unknown' }, 1);
  metrics.set(
    'tvboxhub_last_publish_timestamp_seconds',
    {},
    status.generatedAt ? Math.floor(Date.parse(status.generatedAt) / 1000) : 0,
  );
  const publishedAt = Date.parse(status.generatedAt || '');
  metrics.set(
    'tvboxhub_publish_age_seconds',
    {},
    Number.isFinite(publishedAt) ? Math.max(0, Math.round((Date.now() - publishedAt) / 1000)) : -1,
  );
  const checkedAt = Date.parse(status.checkedAt || '');
  metrics.set(
    'tvboxhub_status_age_seconds',
    {},
    Number.isFinite(checkedAt) ? Math.max(0, Math.round((Date.now() - checkedAt) / 1000)) : -1,
  );
  metrics.set('tvboxhub_sites', {}, totals.sites || 0);
  metrics.set('tvboxhub_available_sites', {}, totals.availableSites ?? totals.sites ?? 0);
  metrics.set('tvboxhub_leaves', {}, totals.leaves || 0);
  metrics.set('tvboxhub_home_sections', {}, totals.homeSections || 0);
  metrics.set('tvboxhub_sources_total', {}, totals.sources || 0);
  metrics.set('tvboxhub_sources_healthy', {}, totals.healthy || 0);
  metrics.set('tvboxhub_sources_degraded', {}, totals.degraded || 0);
  metrics.set('tvboxhub_sources_failed', {}, totals.failed || 0);
  metrics.set('tvboxhub_build_duration_seconds', {}, (status.durationMs || 0) / 1000);

  for (const source of status.sources || []) {
    const labels = { id: source.id, name: source.name };
    metrics.set('tvboxhub_source_up', labels, source.status === 'healthy' || source.status === 'degraded' ? 1 : 0);
    metrics.set('tvboxhub_source_sites', labels, source.sites || 0);
    metrics.set('tvboxhub_source_latency_ms', labels, source.latencyMs || 0);
    metrics.set('tvboxhub_source_fail_streak', labels, source.failStreak || 0);
    metrics.set(
      'tvboxhub_source_last_success_timestamp_seconds',
      labels,
      source.lastSuccessAt ? Math.floor(Date.parse(source.lastSuccessAt) / 1000) : 0,
    );
  }
}
