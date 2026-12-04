import { mapLimit, nowIso } from './util.js';
import { loadSource, readSourceCache } from './source.js';
import { mergeParts } from './merge.js';
import { buildSingleAggregate } from './select.js';
import { getSourceState, loadState, saveState } from './state.js';
import { publishArtifacts, publishFailure } from './publish.js';
import { breakerRemainingMs, isBreakerOpen, recordFailure, recordSuccess } from './breaker.js';
import { errorMessage } from './log.js';
import { VERSION } from '../version.js';
import { setStatusGauges } from './metrics.js';

/**
 * Orchestrates one aggregation cycle:
 *   fetch (mirror failover + cache) -> normalize -> merge -> publish -> persist state
 *
 * A cycle never deletes the previous published config: if every source fails,
 * only status.json is updated and clients keep the last good build.
 */
export class Aggregator {
  constructor({ config, logger, metrics = null }) {
    this.config = config;
    this.logger = logger;
    this.metrics = metrics;
    this.state = null;
    this.running = null;
    this.lastStatus = null;
  }

  async init() {
    this.state = await loadState(this.config);
    return this;
  }

  isRunning() {
    return Boolean(this.running);
  }

  async runOnce({ reason = 'manual', force = false } = {}) {
    if (this.running) return { skipped: true, reason: 'already-running' };
    this.running = this.#run({ reason, force }).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async #run({ reason, force }) {
    const startedAt = Date.now();
    const settings = { ...this.config.settings, cacheDir: this.config.cacheDir };
    const state = await loadState(this.config);
    this.state = state;
    const sources = this.config.sources.filter((source) => source.enabled);

    this.logger.info('开始聚合', { reason, sources: sources.length, force });

    const results = await mapLimit(sources, settings.concurrency, async (source) => {
      const sourceState = getSourceState(state, source);
      const sourceLogger = this.logger.child({ source: source.id });

      try {
        if (!force && isBreakerOpen(sourceState)) {
          const cached = await readSourceCache(settings, source);
          if (cached) {
            return {
              source,
              ok: true,
              stale: true,
              skipped: true,
              partial: false,
              parts: cached.parts,
              activeUrl: cached.url,
              etag: cached.etag,
              lastModified: cached.lastModified,
              latencyMs: 0,
              warnings: ['熔断中，使用最后可用缓存'],
              error: sourceState.error,
              cacheAgeMs: Date.now() - Date.parse(cached.checkedAt || cached.fetchedAt || 0),
            };
          }
          return {
            source,
            ok: false,
            stale: true,
            skipped: true,
            parts: [],
            error: `熔断中，约 ${Math.max(1, Math.ceil(breakerRemainingMs(sourceState) / 60000))} 分钟后重试`,
            latencyMs: 0,
            warnings: [],
          };
        }

        const result = await loadSource({ source, state: sourceState, settings, logger: sourceLogger });
        return { source, ...result };
      } catch (error) {
        sourceLogger.error('源处理异常', { error: errorMessage(error) });
        return {
          source,
          ok: false,
          stale: true,
          partial: false,
          parts: [],
          error: errorMessage(error),
          latencyMs: Date.now() - startedAt,
          warnings: [],
        };
      }
    });

    for (const result of results) {
      const sourceState = getSourceState(state, result.source);
      if (result.skipped) {
        sourceState.status = result.ok ? 'degraded' : 'failed';
        sourceState.stale = true;
        if (!result.ok) sourceState.error = result.error;
        continue;
      }
      applyResult(sourceState, result, settings);
    }

    const parts = [];
    for (const result of results) {
      if (!result.ok) continue;
      for (const part of result.parts || []) {
        parts.push({
          ...part,
          sourceId: result.source.id,
          sourceName: result.source.name,
          priority: result.source.priority,
          stale: Boolean(result.stale),
          tags: result.source.tags,
        });
      }
    }

    if (parts.length === 0) {
      const error = '所有源均不可用，且没有可用的历史缓存';
      const status = this.#buildStatus({
        state,
        results,
        aggregate: null,
        ok: false,
        error,
        reason,
        durationMs: Date.now() - startedAt,
      });
      await this.#finishFailure({ status, state, error });
      return { ok: false, status, error };
    }

    let aggregate;
    try {
      aggregate =
        settings.aggregationMode === 'single'
          ? buildSingleAggregate(parts, settings)
          : mergeParts(parts, settings);
    } catch (error) {
      const status = this.#buildStatus({
        state,
        results,
        aggregate: null,
        ok: false,
        error: errorMessage(error),
        reason,
        durationMs: Date.now() - startedAt,
      });
      await this.#finishFailure({ status, state, error: errorMessage(error) });
      return { ok: false, status, error: errorMessage(error) };
    }

    const status = this.#buildStatus({
      state,
      results,
      aggregate,
      ok: true,
      error: null,
      reason,
      durationMs: Date.now() - startedAt,
    });

    const sourceParts = {};
    const sourceTrees = {};
    for (const result of results) {
      if (result.ok && Array.isArray(result.parts) && result.parts.length > 0) {
        sourceParts[result.source.id] = {
          parts: result.parts,
          kind: result.kind || (result.parts.length > 1 ? 'multi' : 'single'),
          allowCredentials: Boolean(result.source.allowCredentials),
        };
        sourceTrees[result.source.id] = result.tree || null;
      }
    }

    const published = await publishArtifacts({
      config: this.config,
      aggregate,
      sourceParts,
      sourceTrees,
      status,
      logger: this.logger,
    });

    await this.#persistState(state);
    this.lastStatus = published.status;
    this.#updateMetrics(published.status);

    this.logger.info('聚合完成', {
      ok: true,
      sites: published.status.totals.sites,
      sources: published.status.totals.sources,
      healthy: published.status.totals.healthy,
      degraded: published.status.totals.degraded,
      failed: published.status.totals.failed,
      buildId: published.buildId,
      changed: published.changed,
      durationMs: published.status.durationMs,
    });

    return { ok: true, status: published.status, manifest: published.manifest, aggregate };
  }

  async #finishFailure({ status, state, error }) {
    const failedStatus = await publishFailure({ config: this.config, status, logger: this.logger });
    await this.#persistState(state);
    this.lastStatus = failedStatus;
    this.#updateMetrics(failedStatus);
    this.logger.error('本次聚合没有产出可用配置', { error });
  }

  async #persistState(state) {
    try {
      await saveState(this.config, state);
    } catch (error) {
      this.logger.warn('状态文件写入失败', { error: errorMessage(error) });
    }
  }

  #buildStatus({ state, results, aggregate, ok, error, reason, durationMs }) {
    const enabled = this.config.sources.filter((source) => source.enabled);
    const sources = enabled.map((source) => {
      const sourceState = state.sources[source.id] || {};
      return {
        id: source.id,
        name: source.name,
        priority: source.priority,
        enabled: true,
        tags: source.tags,
        note: source.note,
        status: sourceState.status || 'unknown',
        kind: sourceState.kind || 'unknown',
        stale: Boolean(sourceState.stale),
        sites: Number(sourceState.sites || 0),
        parts: Number(sourceState.parts || 0),
        latencyMs: sourceState.latencyMs ?? null,
        lastAttemptAt: sourceState.lastAttemptAt || null,
        lastSuccessAt: sourceState.lastSuccessAt || null,
        failStreak: Number(sourceState.failStreak || 0),
        breakerOpen: isBreakerOpen(sourceState),
        activeUrl: sourceState.activeUrl || null,
        error: sourceState.error || null,
        warnings: Array.isArray(sourceState.warnings) ? sourceState.warnings.slice(0, 5) : [],
      };
    });

    const count = (status) => sources.filter((source) => source.status === status).length;
    const aggregateStats = aggregate?.stats || {
      sites: 0,
      availableSites: 0,
      leaves: 0,
      homeSections: 0,
      parses: 0,
      lives: 0,
      excludedBySpider: 0,
      duplicatesDropped: 0,
      staleSources: [],
    };

    return {
      schemaVersion: 1,
      ok,
      version: VERSION,
      buildId: null,
      generatedAt: null,
      checkedAt: nowIso(),
      durationMs,
      reason,
      error: error || null,
      totals: {
        sources: sources.length,
        healthy: count('healthy'),
        degraded: count('degraded'),
        failed: count('failed'),
        unknown: count('unknown'),
        mode: this.config.settings.aggregationMode,
        multiMode: this.config.settings.multiMode,
        sites: aggregateStats.sites,
        availableSites: aggregateStats.availableSites ?? aggregateStats.sites,
        leaves: aggregateStats.leaves ?? 0,
        homeSections: aggregateStats.homeSections ?? 0,
        parses: aggregateStats.parses,
        lives: aggregateStats.lives,
        excludedBySpider: aggregateStats.excludedBySpider,
        duplicatesDropped: aggregateStats.duplicatesDropped,
        staleSources: aggregateStats.staleSources || [],
      },
      selected: aggregate?.meta.selected || null,
      spider: {
        strategy: aggregate?.meta.spider?.strategy || this.config.settings.spiderStrategy,
        chosen: aggregate?.meta.spider?.chosen || null,
        group: aggregate?.meta.spider?.group || 'none',
        groups: aggregate?.spiderGroups || aggregate?.meta.spider?.groups || [],
      },
      sources,
      artifacts: {},
    };
  }

  #updateMetrics(status) {
    if (!this.metrics) return;
    setStatusGauges(this.metrics, status);
    this.metrics.inc('tvboxhub_builds_total', { result: status.ok ? 'success' : 'failure' });
  }
}

function applyResult(sourceState, result, settings) {
  sourceState.lastAttemptAt = nowIso();
  sourceState.latencyMs = result.latencyMs ?? null;
  sourceState.warnings = (result.warnings || []).slice(0, 5);
  sourceState.parts = result.parts?.length || 0;
  sourceState.sites = (result.parts || []).reduce((sum, part) => sum + (part.config?.sites?.length || 0), 0);
  sourceState.error = result.error || null;
  sourceState.stale = Boolean(result.stale);
  if (result.kind) sourceState.kind = result.kind;

  if (result.ok) {
    if (result.stale) {
      recordFailure(sourceState, settings.breaker);
      sourceState.status = 'degraded';
    } else {
      recordSuccess(sourceState);
      sourceState.status = result.partial ? 'degraded' : 'healthy';
    }
    if (result.activeUrl) sourceState.activeUrl = result.activeUrl;
    if (result.etag !== undefined) sourceState.etag = result.etag;
    if (result.lastModified !== undefined) sourceState.lastModified = result.lastModified;
    sourceState.cacheAgeMs = result.cacheAgeMs || 0;
    sourceState.notModified = Boolean(result.notModified);
    return;
  }

  recordFailure(sourceState, settings.breaker);
  sourceState.status = 'failed';
  sourceState.stale = true;
}
