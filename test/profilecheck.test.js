import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { checkProfile, reasonProfile } from '../src/analysis/profilecheck.js';
import { startServer } from './helpers.js';

const MIN = 60000;
const HOUR = 60 * MIN;
const t0 = Date.UTC(2026, 11, 20);
const activity = t0 + 14 * HOUR;
const ended = activity + 117.8 * MIN;

let s;
let n = 0;

before(async () => {
  s = await startServer();
  const insert = (collection, doc) => s.ctx.data.collection(collection).insert({
    identifier: `check-${n++}`, app: 'AAPS', isValid: true, utcOffset: 0, srvCreated: doc.date, srvModified: doc.date, created_at: new Date(doc.date).toISOString(), ...doc,
  });
  const at = (time, value) => ({ time, timeAsSeconds: Number(time.slice(0, 2)) * 3600, value });
  const json = (pct) => ({
    units: 'mmol', dia: 9, timezone: 'UTC', basal: [at('00:00', pct / 100)], sens: [at('00:00', 510 / pct)],
    carbratio: [at('00:00', 914.7 / pct), at('18:00', 800 / pct)], target_low: [at('00:00', 5.5)], target_high: [at('00:00', 6.5)],
  });
  const switchTo = (date, pct, ms) => insert('treatments', {
    eventType: 'Profile Switch', date, profile: 'P', percentage: pct, duration: Math.floor(ms / MIN), durationInMilliseconds: ms, profileJson: JSON.stringify(json(100)),
  });
  const effective = (date, pct) => insert('treatments', {
    eventType: 'Note', date, notes: 'P', originalProfileName: 'P', originalPercentage: pct, originalTimeshift: 0, profileJson: JSON.stringify(json(pct)),
  });
  await insert('profile', { date: t0 - 48 * HOUR, defaultProfile: 'P', store: { P: json(100) } });
  await switchTo(t0 - 24 * HOUR, 100, 0);
  await effective(t0 - 24 * HOUR + 3000, 100);
  await switchTo(activity, 50, 117.8 * MIN);
  await effective(activity + 3000, 50);
  await effective(ended, 100);
  // A run every 10 minutes, its ISF and carb ratio rounded as AAPS writes them.
  for (let t = t0 + 10 * HOUR; t < t0 + 20 * HOUR; t += 10 * MIN) {
    const f = t >= activity && t < ended ? 2 : 1;
    const ratio = 1.09;
    const reason = `COB: 0, Dev: 1.2, BGI: -0.3, ISF: ${(5.1 * f / ratio).toFixed(1)}, CR: ${((t < t0 + 18 * HOUR ? 9.147 : 8) * f).toFixed(2)}, Target: 6.0, minPredBG 6.5; insulinReq 0`;
    await insert('devicestatus', { date: t + 20000, openaps: { suggested: { bg: 120, reason, algorithm: 'SMB', runningDynamicIsf: false, sensitivityRatio: ratio } } });
  }
});
after(() => s.close());

const period = { from: t0, to: t0 + 24 * HOUR };

test('a reason names the ISF and carb ratio AAPS dosed with', () => {
  assert.deepEqual(reasonProfile('COB: 0, Dev: 1.2, BGI: -0.3, ISF: 5.1, CR: 9.15, Target: 6.0'), { isf: 5.1, carbRatio: 9.15 });
  assert.deepEqual(reasonProfile('Dosing sensitivity: 28.7;COB: 0, ISF: 28, CR: 9'), { isf: 28, carbRatio: 9 });
  assert.deepEqual(reasonProfile('no profile'), { isf: null, carbRatio: null });
  assert.deepEqual(reasonProfile(null), { isf: null, carbRatio: null });
});

test('loopk has the profile the runs used, through an activity and the schedule', async () => {
  assert.deepEqual(await checkProfile(s.ctx.data, period), { runs: 60, compared: 60, differences: [] });
});

test('a profile in effect that stays at the percentage of an ended switch is found', async () => {
  const { data } = s.ctx;
  const during = await data.profiles.switchedAt(activity + HOUR);
  const stuck = { ...data, profiles: { ...data.profiles, switchedAt: async (t) => (t < activity ? data.profiles.switchedAt(t) : { ...during }) } };
  const { differences } = await checkProfile(stuck, period);
  assert.deepEqual(differences.map((d) => [d.what, d.from, d.loopk, d.aaps]), [
    ['carb ratio', ended + 2.2 * MIN + 20000, 18.29, 9.15],
    ['ISF', ended + 2.2 * MIN + 20000, 10.2, 5.12],
    ['carb ratio', t0 + 18 * HOUR + 20000, 16, 8],
  ]);
});

test('a profile timeline that stays at the percentage of an ended switch is found', async () => {
  const { data } = s.ctx;
  const treatments = {
    ...data.treatments,
    forModel: async (from, to) => {
      const t = await data.treatments.forModel(from, to);
      return { ...t, profileSwitches: t.profileSwitches.map((x) => ({ ...x, duration: 0 })) };
    },
  };
  const { differences } = await checkProfile({ ...data, treatments }, period);
  assert.deepEqual(differences.map((d) => [d.what, d.from, d.runs, d.loopk, d.aaps]), [['percentage', ended + 2.2 * MIN + 20000, 24, 50, 100]]);
});
