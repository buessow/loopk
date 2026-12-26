// The profile in effect over time is worked out three times: by the server
// (src/predict/grid.js), the chart (public/model.js) and the training of the
// forecast model (modelling/glupred/grid.py, tests/test_glupred.py). All
// three answer the cases of fixtures/profiletimeline.json alike.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import request from 'supertest';
import { startServer, tokenFor } from './helpers.js';
import { basalSegments, profileTimeline } from '../public/model.js';
import { profileEvents, profileRates } from '../src/predict/grid.js';
import { zoneOffset } from '../src/predict/index.js';

const MIN = 60000;
const HOUR = 60 * MIN;
const read = (path) => fs.readFile(new URL(path, import.meta.url), 'utf8');
const { timeZone, stores, cases } = JSON.parse(await read('fixtures/profiletimeline.json'));
// The chart reads schedules by the browser's local time.
process.env.TZ = timeZone;

const profileDoc = { defaultProfile: 'P', store: Object.fromEntries(Object.entries(stores).map(([name, basal]) => [name, { units: 'mmol', timezone: timeZone, basal }])) };
const documents = (c) => c.switches.map(({ embedded, date, ...d }) => ({
  ...d, date: Date.parse(date), ...(embedded && { profileJson: JSON.stringify(profileDoc.store[embedded]) }),
}));
const probes = (c) => c.expect.map(([at]) => Date.parse(at));
const near = (rates) => rates.map((r) => Math.round(r * 1000) / 1000);
const expected = (c) => c.expect.map(([, rate]) => rate);

let s;
let post;

before(async () => {
  s = await startServer();
  const writer = await tokenFor(s.ctx, 'aaps');
  post = (col, doc) => request(s.app).post(`/api/v3/${col}`).set({ Authorization: `Bearer ${writer.jwt}` })
    .send({ app: 'test', device: 'test', utcOffset: 0, ...doc }).expect(201);
  await post('profile', { date: Date.parse('2026-01-01T00:00:00Z'), ...profileDoc });
});
after(() => s.close());

for (const c of cases) {
  test(`the server and the chart agree: ${c.name}`, async () => {
    const at = probes(c);
    const docs = documents(c);

    const timeline = profileTimeline(profileDoc, docs);
    const segments = basalSegments({ start: at[0] - HOUR, end: at.at(-1) + HOUR, timeline, temps: [] });
    assert.deepEqual(near(at.map((t) => segments.find((x) => x.t0 <= t && t < x.t1).prof)), expected(c), 'chart');

    await s.ctx.data.pool.query('TRUNCATE treatments CASCADE');
    for (const d of docs) await post('treatments', d);
    const { profileSwitches, profileStores } = await s.ctx.data.treatments.forModel(at[0], at.at(-1) + 1);
    const events = profileEvents(profileSwitches, profileStores);
    const offsetAt = (minute) => zoneOffset(minute * MIN, timeZone);
    assert.deepEqual(near(at.map((t) => profileRates(Math.floor(t / MIN), 1, offsetAt, events)[0])), expected(c), 'server');

    // The training data has the same switches, from its own query.
    const query = /'profile_switches': """([\s\S]*?)"""/.exec(await read('../modelling/glupred/load.py'))[1];
    const { rows } = await s.ctx.data.pool.query(query);
    const all = await s.ctx.data.treatments.forModel(0, at.at(-1) + 1);
    assert.deepEqual(rows.map((r) => ({ ...r, date: new Date(r.date).getTime(), timeshift: Number(r.timeshift) })), all.profileSwitches, 'training data');
  });
}
