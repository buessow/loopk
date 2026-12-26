// A day as AAPS uploads it, with what tidy test data leaves out: an activity
// ended early, a switch cancelled within seconds, the notes of the effective
// profiles, temp basals replaced and cancelled, a priming, a deleted record,
// and the end of summer time. Made-up values; the totals are worked out by
// hand below. The server, the Nightscout source and the chart agree on them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { nightscoutSource } from '../src/data/nightscout/index.js';
import { profile, profiles, treatmentRecords } from '../src/mcp/data.js';
import { hourlyTotals, COLUMNS } from '../src/reports/index.js';
import { buildModel } from '../public/model.js';
import { startServer, tokenFor } from './helpers.js';

const timeZone = 'Europe/Zurich';
process.env.TZ = timeZone; // the chart's local time

const MIN = 60000;
const HOUR = 60 * MIN;
const summer = (time) => Date.parse(`2026-10-25T${time}+02:00`);
const winter = (time) => Date.parse(`2026-10-25T${time}+01:00`);
const from = summer('00:00:00'); // Sunday, 25 hours long
const to = Date.parse('2026-10-26T00:00:00+01:00');
const accident = winter('03:27:54');
const activity = winter('14:00:00');
const ACTIVITY = 7068000; // 117.8 of the 180 minutes planned
const ended = activity + ACTIVITY;

const at = (time, value) => ({ time, timeAsSeconds: Number(time.slice(0, 2)) * 3600, value });
/** The profile with a percentage applied, as AAPS embeds it in an effective switch. */
const json = (pct = 100) => ({
  units: 'mmol', dia: 9, timezone: timeZone,
  basal: [at('00:00', 0.6 * pct / 100), at('06:00', 1 * pct / 100), at('22:00', 0.8 * pct / 100)],
  sens: [at('00:00', 5 * 100 / pct)], carbratio: [at('00:00', 9 * 100 / pct)],
  target_low: [at('00:00', 5.5)], target_high: [at('00:00', 6.5)],
});
const switchTo = (date, pct, ms, planned = ms) => ({
  eventType: 'Profile Switch', date, profile: pct === 100 ? 'Default' : `Default (${pct}%)`, originalProfileName: 'Default',
  percentage: pct, timeshift: 0, duration: Math.floor(ms / MIN), durationInMilliseconds: ms, originalDuration: planned, profileJson: JSON.stringify(json()),
});
const effective = (date, pct) => ({
  eventType: 'Note', date, notes: pct === 100 ? 'Default' : `Default (${pct}%)`, originalProfileName: 'Default',
  originalCustomizedName: pct === 100 ? 'Default' : `Default (${pct}%)`, originalPercentage: pct, originalTimeshift: 0,
  originalDuration: 0, originalEnd: 0, profileJson: JSON.stringify(json(pct)),
});
const temp = (date, rate, minutes) => ({
  eventType: 'Temp Basal', date, rate, absolute: rate, duration: Math.floor(minutes), durationInMilliseconds: minutes * MIN, type: 'NORMAL',
});

const DAY = [
  switchTo(from - 72 * HOUR, 100, 0),
  effective(from - 72 * HOUR + 3000, 100),
  // 2 U/h for 30 minutes, replaced after 10 by none for an hour, cancelled 20 minutes later
  temp(summer('01:00:00'), 2, 30),
  temp(summer('01:10:00'), 0, 60),
  temp(summer('01:30:00'), 0, 0),
  // in the second 02:30 of the night
  temp(winter('02:30:00'), 1.6, 30),
  switchTo(accident, 50, 6000),
  effective(accident + 3000, 50),
  effective(accident + 6000, 100),
  { eventType: 'Meal Bolus', date: winter('08:00:00'), carbs: 40 },
  { eventType: 'Meal Bolus', date: winter('08:00:05'), insulin: 4, type: 'NORMAL' },
  { eventType: 'Correction Bolus', date: winter('09:00:00'), insulin: 0.3, type: 'SMB', isSMB: true },
  { eventType: 'Correction Bolus', date: winter('09:05:00'), insulin: 0.2, type: 'SMB', isSMB: true },
  { eventType: 'Correction Bolus', date: winter('11:00:00'), insulin: 1, type: 'PRIMING' },
  { eventType: 'Note', date: winter('11:30:00'), notes: 'AAPS started' },
  switchTo(activity, 50, ACTIVITY, 180 * MIN),
  effective(activity + 3000, 50),
  { eventType: 'Temporary Target', date: activity, duration: 117, durationInMilliseconds: ACTIVITY, targetBottom: 140, targetTop: 140, units: 'mg/dl', reason: 'Activity' },
  temp(winter('14:30:00'), 0, 60),
  effective(ended, 100),
];
const DELETED = temp(winter('18:00:00'), 5, 60);

// The profile: 0.6 U/h to 06:00 (7 hours), 1 to 22:00 and 0.8 to midnight, less half of it for the activity.
const PROFILE_BASAL = 7 * 0.6 + 16 * 1 + 2 * 0.8 - ACTIVITY / HOUR * 0.5;
// The temps instead of it: +1.4 U/h for 10 minutes, -0.6 for 20, +1 for 30, and -0.5 for an hour of the activity.
const BASAL = PROFILE_BASAL + 1.4 / 6 - 0.6 / 3 + 1 / 2 - 0.5;
const close = (value, expected, message, within = 0.02) => assert.ok(Math.abs(value - expected) < within, `${message}: ${value}, not ${expected}`);

let s;
let ns;
let sources;

before(async () => {
  s = await startServer();
  const writer = await tokenFor(s.ctx, 'aaps');
  const reader = await tokenFor(s.ctx, 'agent', { canWrite: false });
  const headers = { Authorization: `Bearer ${writer.jwt}` };
  const post = async (col, doc) => (await request(s.app).post(`/api/v3/${col}`).set(headers)
    .send({ app: 'AAPS', device: 'phone', utcOffset: doc.date < winter('02:00:00') ? 120 : 60, isValid: true, ...doc }).expect(201)).body;
  await post('profile', { date: from - 96 * HOUR, defaultProfile: 'Default', store: { Default: json() } });
  for (let t = from - HOUR; t <= to; t += 5 * MIN) await post('entries', { type: 'sgv', date: t, sgv: 120 });
  for (const doc of DAY) await post('treatments', doc);
  const { identifier } = await post('treatments', DELETED);
  await request(s.app).delete(`/api/v3/treatments/${identifier}`).set(headers).expect(200);
  ns = await nightscoutSource({ url: s.url, token: reader.accessToken });
  sources = [['Postgres', s.ctx.data], ['Nightscout', ns]];
});
after(async () => {
  await ns?.close();
  await s?.close();
});

test('the totals of the day are its delivered insulin', async () => {
  for (const [name, data] of sources) {
    const { rows } = await hourlyTotals(data, { from, to, timeZone });
    const sum = (column) => rows.reduce((total, r) => total + r[COLUMNS.indexOf(column)], 0);
    assert.equal(rows.length, 25, name);
    close(sum('profileBasal'), PROFILE_BASAL, `${name}, profile basal`);
    close(sum('basal'), BASAL, `${name}, basal`);
    close(sum('bolus'), 4.5, `${name}, boluses without the priming`);
    assert.equal(sum('carbs'), 40, name);
  }
});

test('the chart draws the basal the server counts', () => {
  const { basal } = buildModel({
    entries: [], treatments: DAY, heartrate: [], devicestatus: [], predictions: [],
    profile: { defaultProfile: 'Default', store: { Default: json() } }, start: from, now: to,
  });
  const units = (key) => basal.reduce((total, x) => total + x[key] * (x.t1 - x.t0) / HOUR, 0);
  close(units('prof'), PROFILE_BASAL, 'profile basal');
  close(units('rate'), BASAL, 'basal');
});

test('the profile in effect follows the day', async () => {
  for (const [name, data] of sources) {
    const seen = [];
    for (const t of [from, accident + MIN, activity - MIN, activity + HOUR, ended + MIN, to]) {
      const p = await profile(data, { at: t, units: 'mmol/L', timeZone });
      seen.push(p.percentage);
      assert.deepEqual([p.name, p.isfPerUnit, p.basalUnitsPerHour[1]], ['Default', [['00:00', 5]], ['06:00', 1]], name);
    }
    assert.deepEqual(seen, [100, 100, 100, 50, 100, 100], name);
  }
});

test('the profile usage an agent reads has the activity alone at 50%', async () => {
  for (const [name, data] of sources) {
    const { hours, profiles: [used, ...others] } = await profiles(data, { from, to, timeZone });
    assert.deepEqual([hours, others.length, used.name, used.current], [25, 0, 'Default', true], name);
    assert.deepEqual(used.basalUnitsPerHour, [['00:00', 0.6], ['06:00', 1], ['22:00', 0.8]], name);
    const [half, full] = used.percentages;
    assert.deepEqual([half.percentage, half.hours, full.percentage, full.hours], [50, 2, 100, 23.1], name);
    close(half.basalUnits + full.basalUnits, BASAL, `${name}, basal`, 0.11); // each to 0.1 U
    // hours of the day with nothing but one percentage: 12:00 is, 14:00 is all activity
    assert.deepEqual(full.byHourOfDay.find(([h]) => h === 12), [12, 1, 0, null], name);
    assert.ok(!full.byHourOfDay.some(([h]) => h === 14), name);
  }
});

test('an agent reads the treatments that count', async () => {
  for (const [name, data] of sources) {
    const { treatments } = await treatmentRecords(data, { from, to, units: 'mmol/L', timeZone });
    assert.ok(!treatments.some((t) => t.rate === 5), `${name}: the deleted temp basal`);
    assert.ok(!treatments.some((t) => t.insulin === 1), `${name}: the priming`);
    assert.equal(treatments.find((t) => t.rate === 1.6).time, '2026-10-25T02:30:00+01:00', name);
    assert.deepEqual(treatments.filter((t) => t.event === 'Profile Switch').map((t) => [t.percentage, t.minutes]), [[50, 0.1], [50, 117.8]], name);
  }
});
