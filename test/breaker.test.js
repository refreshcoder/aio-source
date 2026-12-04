import test from 'node:test';
import assert from 'node:assert/strict';
import {
  breakerRemainingMs,
  defaultSourceState,
  isBreakerOpen,
  recordFailure,
  recordSuccess,
} from '../src/lib/breaker.js';

test('opens the circuit after the failure threshold', () => {
  const state = defaultSourceState({ id: 'a', name: 'A' });
  const now = 1_000_000;
  recordFailure(state, { failureThreshold: 2, cooldownMinutes: 10 }, now);
  assert.equal(isBreakerOpen(state, now), false);
  recordFailure(state, { failureThreshold: 2, cooldownMinutes: 10 }, now);
  assert.equal(isBreakerOpen(state, now), true);
  assert.equal(state.failStreak, 2);
  assert.equal(breakerRemainingMs(state, now), 10 * 60_000);
});

test('cooldown grows exponentially and is capped', () => {
  const state = defaultSourceState({ id: 'a', name: 'A' });
  const now = 1_000_000;
  const options = { failureThreshold: 1, cooldownMinutes: 10, maxCooldownMinutes: 45 };

  recordFailure(state, options, now);
  assert.equal(state.openUntil - now, 10 * 60_000);

  recordFailure(state, options, now);
  assert.equal(state.openUntil - now, 20 * 60_000);

  recordFailure(state, options, now);
  assert.equal(state.openUntil - now, 40 * 60_000);

  recordFailure(state, options, now);
  assert.equal(state.openUntil - now, 45 * 60_000);
});

test('success resets the circuit', () => {
  const state = defaultSourceState({ id: 'a', name: 'A' });
  const now = 1_000_000;
  recordFailure(state, { failureThreshold: 1, cooldownMinutes: 10 }, now);
  assert.equal(isBreakerOpen(state, now), true);

  recordSuccess(state);
  assert.equal(state.failStreak, 0);
  assert.equal(state.openUntil, 0);
  assert.equal(isBreakerOpen(state, now), false);
  assert.ok(state.lastSuccessAt);
});
