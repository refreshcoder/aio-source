import { readFileIfExists, renameCorrupt, writeJson } from './util.js';
import { defaultSourceState } from './breaker.js';

const STATE_VERSION = 1;

export async function loadState(config) {
  const state = { version: STATE_VERSION, updatedAt: null, sources: {} };
  const text = await readFileIfExists(config.statePath);
  if (!text) return state;

  try {
    const raw = JSON.parse(text);
    if (raw && typeof raw === 'object' && raw.sources && typeof raw.sources === 'object') {
      for (const [id, value] of Object.entries(raw.sources)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          state.sources[id] = { ...value };
        }
      }
      state.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null;
    }
  } catch {
    // Keep the corrupt file for post-mortem debugging, then start clean.
    await renameCorrupt(config.statePath).catch(() => {});
  }
  return state;
}

export async function saveState(config, state) {
  state.version = STATE_VERSION;
  state.updatedAt = new Date().toISOString();
  await writeJson(config.statePath, state);
}

export function getSourceState(state, source) {
  const existing = state.sources[source.id];
  if (!existing) {
    const fresh = defaultSourceState(source);
    state.sources[source.id] = fresh;
    return fresh;
  }
  const defaults = defaultSourceState(source);
  for (const [key, value] of Object.entries(defaults)) {
    if (existing[key] === undefined) existing[key] = value;
  }
  existing.name = source.name;
  return existing;
}
