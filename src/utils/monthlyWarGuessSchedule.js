import { createMonthlyWarGuessWindows } from './apexRules.js';

const CDN_BASE = 'https://xxz-xyzw-res.hortorgames.com/data';
const CACHE_KEY = 'monthly-war-guess-schedule';
const VALID_VERSION = /^[\w-]+$/;

function readCache(storage) {
  try {
    storage ??= globalThis.localStorage;
    const cached = JSON.parse(storage?.getItem(CACHE_KEY) ?? 'null');
    if (typeof cached?.version === 'string' && VALID_VERSION.test(cached.version)) {
      return { version: cached.version, windows: createMonthlyWarGuessWindows(cached.finals) };
    }
  } catch {
    // Malformed or unavailable device storage can be replaced by the official schedule.
  }
  return {};
}

export function readCachedMonthlyWarGuessSchedule() {
  return readCache().windows;
}

export async function loadMonthlyWarGuessSchedule({ fetchConfig = globalThis.fetch, storage } = {}) {
  const cached = readCache(storage);
  let windows = cached.windows;
  let refreshed;
  try {
    const catalog = await fetchConfig(`${CDN_BASE}/version.json`, { cache: 'no-cache', signal: AbortSignal.timeout(5000) });
    if (!catalog.ok) return windows;
    const { version } = await catalog.json();
    if (typeof version !== 'string' || !VALID_VERSION.test(version) || version === cached.version) return windows;
    const response = await fetchConfig(`${CDN_BASE}/${version}/config.json`, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) return windows;
    const config = await response.json();
    const finals = Object.values(config?.ApexScheduleConf ?? {})
      .filter(row => row?.ApexStage === 10)
      .map(({ endDate, fightTime }) => ({ endDate, fightTime }));
    refreshed = { version, finals };
    windows = createMonthlyWarGuessWindows(finals);
  } catch {
    return windows;
  }

  try {
    storage ??= globalThis.localStorage;
    storage?.setItem(CACHE_KEY, JSON.stringify(refreshed));
  } catch {
    // A validated response is still usable when device storage is unavailable.
  }
  return windows;
}
