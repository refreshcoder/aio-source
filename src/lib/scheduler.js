import { errorMessage } from './log.js';

/**
 * Self-update loop. Uses a chained timeout (not setInterval) so a slow build
 * never overlaps the next one. Failures shorten the retry delay with a cap.
 */
export function createScheduler({ aggregator, config, logger }) {
  const intervalMs = Math.max(1, config.settings.refreshIntervalMinutes) * 60_000;
  let timer = null;
  let stopped = false;
  let consecutiveFailures = 0;

  async function tick() {
    timer = null;
    if (stopped) return;
    try {
      const result = await aggregator.runOnce({ reason: 'schedule' });
      if (result.skipped) {
        // Another build is running; check again shortly.
        schedule(30_000);
        return;
      }
      if (result.ok) consecutiveFailures = 0;
      else consecutiveFailures += 1;
    } catch (error) {
      consecutiveFailures += 1;
      logger.error('定时聚合异常', { error: errorMessage(error), consecutiveFailures });
    }

    const retryMs =
      consecutiveFailures > 0
        ? Math.min(intervalMs, 5 * 60_000 * 2 ** Math.min(consecutiveFailures - 1, 4))
        : intervalMs;
    schedule(withJitter(retryMs));
  }

  function schedule(delayMs) {
    if (stopped) return;
    timer = setTimeout(tick, delayMs);
    timer.unref?.();
  }

  return {
    start({ delayMs } = {}) {
      if (timer || stopped) return;
      schedule(Number.isFinite(delayMs) ? delayMs : withJitter(intervalMs));
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    get running() {
      return timer !== null;
    },
    get intervalMs() {
      return intervalMs;
    },
  };
}

function withJitter(ms) {
  return Math.max(1000, Math.round(ms * (0.9 + Math.random() * 0.2)));
}
