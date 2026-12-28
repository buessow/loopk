// Profile switches that end: temporary ones as AAPS uploads them (the switch,
// and a note with the effective profile when it starts and when it ends), one
// cancelled within seconds, and temporary ones without AAPS's notes.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { nightscoutSource } from '../src/data/nightscout/index.js';
import { profile } from '../src/mcp/data.js';
import { hourlyTotals, COLUMNS } from '../src/reports/index.js';
import { profileUsage } from '../src/reports/profiles.js';
import { startServer, tokenFor } from './helpers.js';

// The page's module listens on its window; only while it loads, as PGlite
// takes a window for a browser.
globalThis.window = new EventTarget();
const { fetchSwitchesBefore } = await import('../public/documents.js');
delete globalThis.window;

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const t0 = Date.UTC(2026, 10, 30);
const cancelled = t0 + 3 * HOUR; // a 50% switch, for 6 seconds
const activity = t0 + 14 * HOUR; // a 50% switch, for 117.8 minutes
const ended = activity + 117.8 * MIN;
const other = t0 + 2 * DAY; // 150% for 2 hours, without notes
const entry = (time, value) => ({ time, timeAsSeconds: Number(time.slice(0, 2)) * 3600, value });
/** The profile with a percentage applied. */
const json = (pct) => ({
  units: 'mmol', dia: 5, timezone: 'UTC', basal: [entry('00:00', 0.672 * pct / 100), entry('12:00', 1.257 * pct / 100)], sens: [entry('00:00', 5 * 100 / pct)],
  carbratio: [entry('00:00', 9 * 100 / pct)], target_low: [entry('00:00', 5.5)], target_high: [entry('00:00', 6.5)],
});

let s;
let ns;

before(async () => {
  s = await startServer();
  const writer = await tokenFor(s.ctx, 'aaps');
  const reader = await tokenFor(s.ctx, 'agent', { canWrite: false });
  const post = (col, doc) => request(s.app).post(`/api/v3/${col}`).set({ Authorization: `Bearer ${writer.jwt}` })
    .send({ app: 'test', device: 'test', utcOffset: 0, ...doc }).expect(201);
  const switchTo = (date, pct, ms) => post('treatments', {
    eventType: 'Profile Switch', date, profile: pct === 100 ? 'P' : `P (${pct}%)`, percentage: pct, timeshift: 0,
    duration: Math.floor(ms / MIN), durationInMilliseconds: ms, profileJson: JSON.stringify(json(100)),
  });
  const effective = (date, pct) => post('treatments', {
    eventType: 'Note', date, notes: pct === 100 ? 'P' : `P (${pct}%)`, originalProfileName: 'P', originalPercentage: pct,
    originalTimeshift: 0, originalDuration: 0, originalEnd: 0, profileJson: JSON.stringify(json(pct)),
  });

  await post('profile', { date: t0 - 5 * DAY, defaultProfile: 'P', store: { P: json(100) } });
  await post('entries', { type: 'sgv', date: t0 - DAY, sgv: 120 });
  await post('entries', { type: 'sgv', date: t0 + 3 * DAY, sgv: 120 });
  await switchTo(t0 - 4 * DAY, 100, 0);
  await effective(t0 - 4 * DAY + 3000, 100);
  await switchTo(cancelled, 50, 6000);
  await effective(cancelled + 3000, 50);
  await effective(cancelled + 6000, 100);
  await switchTo(activity, 50, 117.8 * MIN);
  await effective(activity + 3000, 50);
  await effective(ended, 100);
  await switchTo(other, 150, 2 * HOUR);
  ns = await nightscoutSource({ url: s.url, token: reader.accessToken });
});
after(async () => {
  await ns?.close();
  await s.close();
});

const sources = () => [['Postgres', s.ctx.data], ['Nightscout', ns]];

test('the profile in effect is back at 100% once a temporary switch has ended', async () => {
  for (const [name, data] of sources()) {
    const at = (t) => profile(data, { at: t, units: 'mmol/L', timeZone: 'UTC' });
    const during = await at(activity + HOUR);
    assert.deepEqual([during.name, during.percentage], ['P', 50], name);
    // the schedules stay those of the profile at 100%
    assert.deepEqual(during.basalUnitsPerHour, [['00:00', 0.672], ['12:00', 1.257]], name);
    assert.deepEqual([during.isfPerUnit, during.carbRatioGramsPerUnit], [[['00:00', 5]], [['00:00', 9]]], name);

    const later = await at(ended + 2 * HOUR);
    assert.deepEqual([later.name, later.percentage, later.since], ['P', 100, '2026-11-30T15:57:48+00:00'], name);
    assert.deepEqual(later.basalUnitsPerHour, during.basalUnitsPerHour, name);
    assert.equal((await at(cancelled + HOUR)).percentage, 100, name);
  }
});

test('a temporary switch without effective switches ends at its duration', async () => {
  for (const [name, data] of sources()) {
    const pct = async (t) => (await profile(data, { at: t, units: 'mmol/L', timeZone: 'UTC' })).percentage;
    assert.equal(await pct(other + HOUR), 150, name);
    assert.equal(await pct(other + 3 * HOUR), 100, name);
  }
});

test('a switch cancelled within its first minute is not permanent', async () => {
  const basal = COLUMNS.indexOf('profileBasal');
  const day = 12 * 0.672 + 12 * 1.257;
  for (const [name, data] of sources()) {
    const u = await profileUsage(data, { from: t0, to: t0 + 2 * DAY, timeZone: 'UTC' });
    // The activity alone is at 50%.
    assert.deepEqual(u.profiles[0].pcts.map((p) => [p.pct, p.minutes]), [[50, 117], [100, 2 * 1440 - 117]], name);
    // A window from after the cancelled switch on goes back to the one before it.
    const { rows } = await hourlyTotals(data, { from: t0 + DAY, to: t0 + 2 * DAY, timeZone: 'UTC' });
    assert.ok(Math.abs(rows.reduce((sum, r) => sum + r[basal], 0) - day) < 0.01, name);
    // The replay takes a switch without a duration for a permanent one.
    const { events } = await data.treatments.forReplay(t0, t0 + DAY);
    assert.deepEqual(events.map((e) => Math.round(e.duration * 10) / 10), [0.1, 117.8], name);
  }
});

test('the glucose page finds the switch in effect and the permanent one before it', async () => {
  // The page's requests, answered by the Postgres source and by the Nightscout one.
  const viaSource = async (path) => {
    const p = new URL(path, s.url).searchParams;
    const filter = [...p].filter(([k]) => !/^(sort|limit)/.test(k)).map(([k, value]) => {
      const [field, operator = 'eq'] = k.split('$');
      return { field, operator, value: field === 'duration' ? Number(value) : value };
    });
    const docs = await fresh.collection('treatments').findMany({ filter, sort: { created_at: -1 }, limit: Number(p.get('limit')), onlyValid: true });
    return { ok: true, status: 200, json: async () => ({ result: docs }) };
  };
  const reader = await tokenFor(s.ctx, 'page', { canWrite: false });
  const fresh = await nightscoutSource({ url: s.url, token: reader.accessToken });
  const { fetch } = globalThis;
  const answers = [
    ['server', (path) => fetch(`${s.url}${path}`, { headers: { Authorization: `Bearer ${reader.jwt}` } })],
    ['Nightscout', viaSource],
  ];
  try {
    for (const [name, answer] of answers) {
      const found = async (t) => {
        globalThis.fetch = answer;
        try {
          return (await fetchSwitchesBefore(t)).map((d) => [d.date, d.percentage]);
        } finally {
          globalThis.fetch = fetch;
        }
      };
      assert.deepEqual(await found(ended + HOUR), [[t0 - 4 * DAY, 100], [activity, 50]], name);
      assert.deepEqual(await found(cancelled + HOUR), [[t0 - 4 * DAY, 100], [cancelled, 50]], name);
      assert.deepEqual(await found(t0), [[t0 - 4 * DAY, 100]], name);
      assert.deepEqual(await found(t0 - 5 * DAY), [], name);
    }
  } finally {
    await fresh.close();
  }
});

test('switches with impossible durations do not break the profile lookup', async () => {
  const writer = await tokenFor(s.ctx, 'old aaps');
  const reader = await tokenFor(s.ctx, 'late agent', { canWrite: false });
  const post = (date, percentage, length) => request(s.app).post('/api/v3/treatments').set({ Authorization: `Bearer ${writer.jwt}` })
    .send({ app: 'AAPS', device: 'test', utcOffset: 0, eventType: 'Profile Switch', date, profile: 'P', percentage, ...length, profileJson: JSON.stringify(json(100)) })
    .expect(201);
  const twice = t0 + 4 * DAY; // 180 minutes, converted to milliseconds twice
  const endless = t0 + 5 * DAY; // ends after the last timestamp Postgres knows
  await post(twice, 70, { duration: 180 * MIN * MIN });
  await post(endless, 80, { durationInMilliseconds: Number.MAX_SAFE_INTEGER });
  const fresh = await nightscoutSource({ url: s.url, token: reader.accessToken });
  try {
    for (const [name, data] of [['Postgres', s.ctx.data], ['Nightscout', fresh]]) {
      const pct = async (t) => (await profile(data, { at: t, units: 'mmol/L', timeZone: 'UTC' })).percentage;
      assert.equal(await pct(twice + HOUR), 70, name);
      assert.equal(await pct(twice + 4 * HOUR), 100, name);
      assert.equal(await pct(endless + DAY), 80, name);
      const [shown] = await data.treatments.between(twice, twice + 1);
      assert.equal(shown.minutes, 180, name);
    }
  } finally {
    await fresh.close();
  }
});
