import { nowIso } from './util.js';

export const BREAKER_DEFAULTS = {
  failureThreshold: 3,
  cooldownMinutes: 10,
  maxCooldownMinutes: 180,
};

export function defaultSourceState(source) {
  return {
    id: source.id,
    name: source.name,
    status: 'unknown',
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    failStreak: 0,
    openUntil: 0,
    latencyMs: null,
    activeUrl: null,
    etag: null,
    lastModified: null,
    parts: 0,
    sites: 0,
    stale: false,
    error: null,
  };
}

export function isBreakerOpen(state, now = Date.now()) {
  return Number(state?.openUntil || 0) > now;
}

export function breakerRemainingMs(state, now = Date.now()) {
  return Math.max(0, Number(state?.openUntil || 0) - now);
}

export function recordSuccess(state) {
  state.failStreak = 0;
  state.openUntil = 0;
  state.lastSuccessAt = nowIso();
  return state;
}

/**
 * Increment the failure streak and open the circuit once the threshold is
 * reached. Cooldown grows exponentially per extra failure and is capped, so a
 * permanently dead source is retried occasionally instead of every cycle.
 */
export function recordFailure(state, options = {}, now = Date.now()) {
  const threshold = Math.max(1, Number(options.failureThreshold) || BREAKER_DEFAULTS.failureThreshold);
  const cooldownMinutes = Math.max(1, Number(options.cooldownMinutes) || BREAKER_DEFAULTS.cooldownMinutes);
  const maxCooldownMinutes = Math.max(
    cooldownMinutes,
    Number(options.maxCooldownMinutes) || BREAKER_DEFAULTS.maxCooldownMinutes,
  );

  state.failStreak = Number(state.failStreak || 0) + 1;
  state.lastFailureAt = nowIso();

  if (state.failStreak >= threshold) {
    const exponent = Math.min(state.failStreak - threshold, 8);
    const cooldownMs = Math.min(cooldownMinutes * 60_000 * 2 ** exponent, maxCooldownMinutes * 60_000);
    state.openUntil = now + cooldownMs;
  }

  return state.openUntil;
}

export function breakerSummary(state, now = Date.now()) {
  if (!state) return { open: false, remainingMs: 0, failStreak: 0 };
  return {
    open: isBreakerOpen(state, now),
    remainingMs: breakerRemainingMs(state, now),
    failStreak: Number(state.failStreak || 0),
  };
}
