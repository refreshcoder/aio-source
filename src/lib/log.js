const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

function normalizeLevel(level) {
  return Object.hasOwn(LEVELS, level) ? level : 'info';
}

function formatField(value) {
  if (typeof value === 'string') return /\s/.test(value) ? JSON.stringify(value) : value;
  if (value instanceof Error) return JSON.stringify(value.message);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Tiny dependency-free structured logger.
 * JSON lines by default when piped; human friendly when attached to a TTY.
 */
export function createLogger({
  level = 'info',
  name = 'tvbox-hub',
  pretty = Boolean(process.stdout.isTTY),
  stream = process.stdout,
  base = {},
} = {}) {
  const threshold = LEVELS[normalizeLevel(level)];

  function write(lvl, message, fields) {
    if (LEVELS[lvl] < threshold) return;
    const payload = { ...base, ...fields };
    if (pretty) {
      const time = new Date().toISOString().slice(11, 19);
      const suffix = Object.entries(payload)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => `${key}=${formatField(value)}`)
        .join(' ');
      stream.write(`${time} ${lvl.toUpperCase().padEnd(5)} ${message}${suffix ? ` ${suffix}` : ''}\n`);
      return;
    }
    stream.write(
      `${JSON.stringify({
        t: new Date().toISOString(),
        level: lvl,
        logger: name,
        msg: message,
        ...payload,
      })}\n`,
    );
  }

  return {
    level: normalizeLevel(level),
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    child(extra) {
      return createLogger({
        level: normalizeLevel(level),
        name,
        pretty,
        stream,
        base: { ...base, ...extra },
      });
    },
  };
}

export function errorMessage(error) {
  if (!error) return 'unknown error';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return '请求超时或已取消';
  return error.message || String(error);
}
