// How long the MCP tools and the requests of the pages take with a season of
// data, at the rate AAPS uploads it. The limits are about ten times what they
// need (each test reports its time), so they catch work that got out of hand,
// not a slow computer; PERFORMANCE_FACTOR=3 triples them for one that is. A
// table read from end to end is still quick at this size, but not with years
// of data: so each query's plan is checked for an index to read it by.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer, tokenFor } from './helpers.js';

// The page's modules listen on their window; only while they load.
globalThis.window = new EventTarget();
const { DEVICESTATUS_FIELDS, TREATMENT_FIELDS } = await import('../public/documents.js');
delete globalThis.window;

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const DAYS = 90;
const RUNS = 5;
const BIG = ['entries', 'treatments', 'devicestatus', 'devicestatus_predictions', 'heartrate'];
const FACTOR = Number(process.env.PERFORMANCE_FACTOR || 1);
const now = Math.floor(Date.now() / (5 * MIN)) * 5 * MIN;
const start = now - DAYS * DAY;

let s;
let client;
let reader;

const at = (time, value) => ({ time, timeAsSeconds: Number(time.slice(0, 2)) * 3600, value });
const json = (pct = 100) => ({
  units: 'mmol', dia: 5, timezone: 'UTC',
  basal: [at('00:00', 0.6 * pct / 100), at('06:00', 1 * pct / 100), at('22:00', 0.8 * pct / 100)],
  sens: [at('00:00', 5 * 100 / pct)], carbratio: [at('00:00', 9 * 100 / pct)],
  target_low: [at('00:00', 5.5)], target_high: [at('00:00', 6.5)],
});
/** Glucose (mg/dL) with a daily and a faster wave, from lows to highs. */
const sgvAt = (t) => Math.max(45, Math.round(145 + 65 * Math.sin(2 * Math.PI * t / DAY) + 45 * Math.sin(2 * Math.PI * t / (3.7 * HOUR))));

/** The documents of the season, by collection. */
function season () {
  const docs = { profile: [], entries: [], treatments: [], devicestatus: [], heartrate: [] };
  const add = (col, date, doc) => docs[col].push({
    identifier: `${col}-${docs[col].length}`, date, created_at: new Date(date).toISOString(), utcOffset: 0, app: 'AAPS', device: 'test',
    srvCreated: date, srvModified: date, isValid: true, ...doc,
  });
  add('profile', start - DAY, { defaultProfile: 'P', store: { P: json() } });
  add('treatments', start - DAY, { eventType: 'Profile Switch', profile: 'P', percentage: 100, timeshift: 0, duration: 0, durationInMilliseconds: 0, profileJson: JSON.stringify(json()) });
  for (let t = start, i = 0; t <= now; t += 5 * MIN, i++) {
    const bg = sgvAt(t);
    add('entries', t, { type: 'sgv', sgv: bg, direction: 'Flat' });
    const curve = Array.from({ length: 48 }, (_, k) => sgvAt(t + k * 5 * MIN));
    const run = {
      bg, eventualBG: curve.at(-1), targetBG: 108, variable_sens: 90, insulinReq: 0.4, COB: 10, IOB: 1.2, rate: 0.8, duration: 30,
      algorithm: 'SMB', runningDynamicIsf: false, sensitivityRatio: 1, deliverAt: new Date(t + 10000).toISOString(), timestamp: new Date(t + 10000).toISOString(),
      predBGs: { IOB: curve, ZT: curve, UAM: curve },
      reason: 'COB: 10, Dev: 1.0, ISF: 5.0, CR: 9, Target: 6.0, minPredBG 7.0, minGuardBG 5.0; Eventual BG 8.0 >= 6.0, insulinReq 0.4',
      consoleError: ['Autosens ratio: 1.0', 'SMB enabled due to COB'],
    };
    add('devicestatus', t + 10000, { device: 'openaps://phone', openaps: { suggested: run, enacted: run, iob: { iob: 1.2, basaliob: 0.2 } } });
    if (i % 2 === 0) add('heartrate', t, { beatsPerMinute: 60 + i % 50, duration: 5 * MIN });
    if (i % 3 === 0) add('treatments', t + 11000, { eventType: 'Temp Basal', rate: 0.8, absolute: 0.8, duration: 30, durationInMilliseconds: 30 * MIN, type: 'NORMAL' });
    if (i % 6 === 0) add('treatments', t + 12000, { eventType: 'Correction Bolus', insulin: 0.3, type: 'SMB', isSMB: true });
    if (i % 72 === 0) add('treatments', t + 13000, { eventType: 'Meal Bolus', insulin: 3, carbs: 35, type: 'NORMAL' });
    // an activity at 50% every other day, with the notes AAPS uploads
    if (i % 576 === 0) {
      add('treatments', t + 14000, { eventType: 'Profile Switch', profile: 'P (50%)', originalProfileName: 'P', percentage: 50, timeshift: 0, duration: 60, durationInMilliseconds: HOUR, profileJson: JSON.stringify(json()) });
      for (const [date, pct] of [[t + 15000, 50], [t + 14000 + HOUR, 100]]) {
        if (date <= now) add('treatments', date, { eventType: 'Note', originalProfileName: 'P', originalPercentage: pct, originalTimeshift: 0, profileJson: JSON.stringify(json(pct)) });
      }
    }
  }
  return docs;
}

before(async () => {
  s = await startServer({ TIME_ZONE: 'UTC' });
  await Promise.all(Object.entries(season()).map(async ([col, docs]) => {
    const store = s.ctx.data.collection(col);
    for (let i = 0; i < docs.length; i += 1000) await store.bulkUpsert(docs.slice(i, i + 1000));
  }));
  // What autovacuum does in production: without it the plans are guesses.
  await s.ctx.data.pool.query('ANALYZE entries, treatments, treatment_profiles, treatment_profile_schedules, devicestatus, devicestatus_predictions, heartrate, profile');
  reader = await tokenFor(s.ctx, 'agent', { canWrite: false });
  client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${s.url}/mcp?token=${reader.accessToken}`)));
});
after(async () => {
  await client?.close();
  await s?.close();
});

/** Runs `fn` once to warm up, then checks the median of RUNS times (ms) against `limit`. */
async function within (t, limit, fn) {
  await fn();
  const times = [];
  for (let i = 0; i < RUNS; i++) {
    const began = performance.now();
    await fn();
    times.push(performance.now() - began);
  }
  const median = times.sort((a, b) => a - b)[Math.floor(RUNS / 2)];
  t.diagnostic(`median ${median.toFixed(0)} ms, limit ${limit * FACTOR} ms`);
  assert.ok(median <= limit * FACTOR, `took ${median.toFixed(0)} ms (median of ${RUNS}), more than ${limit * FACTOR} ms`);
}

/**
 * Runs `fn` and returns its queries that have no index to read a big table by:
 * those Postgres plans to read from end to end even when told to avoid it.
 */
async function withoutIndex (fn) {
  const { pool } = s.ctx.data;
  const { query } = pool;
  const queries = [];
  pool.query = function (text, params, ...rest) {
    if (typeof text === 'string' && /^\s*(SELECT|WITH)\b/i.test(text)) queries.push([text, params]);
    return query.call(this, text, params, ...rest);
  };
  try {
    await fn();
  } finally {
    pool.query = query;
  }
  assert.ok(queries.length, 'no queries seen');
  const found = new Set();
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SET LOCAL enable_seqscan = off');
    for (const [text, params] of queries) {
      const { rows } = await db.query(`EXPLAIN ${text}`, params);
      for (const row of rows) {
        const table = /Seq Scan on (\w+)/.exec(row['QUERY PLAN'])?.[1];
        if (BIG.includes(table)) found.add(`${table}: ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
      }
    }
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
  return [...found];
}

const iso = (t) => new Date(t).toISOString();

// Each tool with its default period, and the longer ones agents ask for.
for (const [tool, args, limit, check] of [
  ['get_status', {}, 100, (r) => r.glucose],
  ['get_profile', {}, 100, (r) => r.name.startsWith('P')],
  ['get_glucose', {}, 100, (r) => r.readings.length > 280],
  ['get_treatments', {}, 100, (r) => r.treatments.length > 140],
  ['get_heart_rate', {}, 100, (r) => r.readings.length > 140],
  ['get_loop_runs', {}, 100, (r) => r.runs.length > 30],
  ['get_loop_settings', {}, 350, (r) => r.values.max_iob],
  ['get_statistics', {}, 150, (r) => r.readings > 4000],
  ['get_statistics', { from: iso(start), group_by: 'day' }, 500, (r) => r.readings > 25000],
  ['get_profile_usage', {}, 300, (r) => r.profiles.length],
  ['get_misses', {}, 600, (r) => r.misses],
  ['simulate_run', { time: iso(now - DAY) }, 600, (r) => r.recorded],
  ['simulate_period', {}, 5000, (r) => r.simulated],
]) {
  test(`${tool} ${args.from ? `over ${DAYS} days ` : ''}answers within its limit, by index`, async (t) => {
    const run = async () => {
      const r = await client.callTool({ name: tool, arguments: args });
      assert.ok(!r.isError, r.content[0].text);
      assert.ok(check(JSON.parse(r.content[0].text)), `unexpected answer: ${r.content[0].text.slice(0, 300)}`);
    };
    await within(t, limit, run);
    assert.deepEqual(await withoutIndex(run), []);
  });
}

const day = `created_at$gte=${iso(now - DAY)}&sort=created_at&limit=1000`;
// What the glucose page loads for a day and polls for, and the reports page.
for (const [name, path, limit, least] of [
  ['a day of glucose', `/api/v3/entries?date$gte=${now - DAY}&sort=date&limit=1000`, 100, 280],
  ['a day of treatments', `/api/v3/treatments?${day}&fields=${TREATMENT_FIELDS}`, 100, 140],
  ['a day of device status', `/api/v3/devicestatus?${day}&fields=${DEVICESTATUS_FIELDS}`, 200, 280],
  ['the latest profile switch', '/api/v3/treatments?eventType$re=Profile%20Switch$&sort$desc=created_at&limit=1', 100, 1],
  ['new device status', `/api/v3/devicestatus/history/${now - 10 * MIN}`, 100, 1],
  ['new treatments', `/api/v3/treatments/history/${now - HOUR}`, 100, 1],
  ['the report of 90 days', `/api/reports/hours?from=${start}&to=${now}`, 500, 1],
]) {
  test(`${name} loads within its limit, by index`, async (t) => {
    const run = async () => {
      const res = await fetch(`${s.url}${path}`, { headers: { Authorization: `Bearer ${reader.jwt}` } });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body).slice(0, 300));
      const list = body.result ?? body.rows;
      assert.ok(list.length >= least, `${list.length} rows`);
    };
    await within(t, limit, run);
    assert.deepEqual(await withoutIndex(run), []);
  });
}
