import assert from 'node:assert/strict';
import test from 'node:test';
import { getMonthlyWarGuessWindow } from '../src/utils/apexRules.js';
import { loadMonthlyWarGuessSchedule } from '../src/utils/monthlyWarGuessSchedule.js';

const windowAt = iso => getMonthlyWarGuessWindow(Date.parse(iso));

test('monthly cheering follows the configured final on a fourth or fifth Sunday', () => {
  assert.equal(windowAt('2026-09-27T12:00:00+08:00').open, true);
  const previousSunday = windowAt('2026-11-22T12:00:00+08:00');
  assert.equal(previousSunday.open, false);
  assert.equal(previousSunday.startsAt, Date.parse('2026-11-29T00:00:00+08:00'));
  assert.equal(windowAt('2026-11-29T12:00:00+08:00').open, true);
});

test('monthly cheering opens at Beijing midnight and closes five minutes before the match', () => {
  assert.equal(windowAt('2026-11-28T15:59:59.999Z').open, false);
  assert.equal(windowAt('2026-11-28T16:00:00Z').open, true);
  assert.equal(windowAt('2026-11-29T19:00:00+08:00').open, true);
  assert.equal(windowAt('2026-11-29T11:54:59.999Z').open, true);
  const cutoff = windowAt('2026-11-29T03:55:00-08:00');
  assert.equal(cutoff.closesAt, Date.parse('2026-11-29T19:55:00+08:00'));
  assert.equal(cutoff.open, false);
  assert.equal(windowAt('2035-11-29T12:00:00+08:00'), null);
});

test('the December 2026 final opens cheering on December 20', () => {
  const startsAt = Date.parse('2026-12-20T00:00:00+08:00');
  const closesAt = Date.parse('2026-12-20T19:55:00+08:00');
  assert.deepEqual(windowAt('2026-12-15T12:00:00+08:00'), { startsAt, closesAt, open: false });
  assert.equal(windowAt('2026-12-20T00:00:00+08:00').open, true);
  assert.equal(windowAt('2026-12-20T19:54:59+08:00').open, true);
  assert.equal(windowAt('2026-12-20T19:55:00+08:00').open, false);
  assert.equal(windowAt('2026-12-27T12:00:00+08:00').open, false);
});

test('an official schedule is cached by version and kept through invalid updates or a network outage', async () => {
  const entries = new Map();
  const storage = { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value) };
  let version = 'fixture-a';
  let final = { ApexStage: 10, endDate: '2026/12/27', fightTime: 72000 };
  let downloads = 0;
  const fetchConfig = async (url) => {
    if (url.endsWith('/version.json')) return Response.json({ version });
    downloads++;
    return Response.json({ ApexScheduleConf: { 182: final } });
  };
  const load = () => loadMonthlyWarGuessSchedule({ storage, fetchConfig });
  const time = Date.parse('2026-12-27T19:54:59+08:00');
  const official = await load();
  assert.equal(getMonthlyWarGuessWindow(time, official).open, true);
  assert.deepEqual(await load(), official);
  assert.equal(downloads, 1);

  version = 'fixture-b';
  final = { ...final, endDate: '2026/12/32' };
  assert.deepEqual(await load(), official);
  assert.deepEqual(await loadMonthlyWarGuessSchedule({ storage, fetchConfig: async () => { throw new Error('offline'); } }), official);

  final = { ...final, endDate: '2026/12/20' };
  const revised = await load();
  assert.equal(getMonthlyWarGuessWindow(time, revised), null);
  assert.deepEqual(await load(), revised);
});
