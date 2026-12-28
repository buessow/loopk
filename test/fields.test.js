// The pages ask only for the fields they read: what they make of those must
// be what they make of the whole documents.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projector } from '../src/api3/tools.js';
import { loopRuns } from '../public/loopruns.js';
import { cobSeries, iobSeries, onBoard } from '../public/model.js';

// The page's module listens on its window; only while it loads.
globalThis.window = new EventTarget();
const { DEVICESTATUS_FIELDS } = await import('../public/documents.js');
delete globalThis.window;

test('fields can be paths into objects and lists', () => {
  const doc = { a: 1, b: { c: 2, d: { e: 3, f: 4 }, n: null }, list: [{ x: 1, y: 2 }, { y: 3 }] };
  assert.deepEqual(projector('a,b.d.e,b.n,missing.x,list.x')(doc), { a: 1, b: { d: { e: 3 }, n: null }, list: [{ x: 1 }, {}] });
  // the whole object wins over a part of it, in any order
  assert.deepEqual(projector('b,b.c')(doc), { b: doc.b });
  assert.deepEqual(projector('b.c,b')(doc), { b: doc.b });
  assert.deepEqual(projector('a.b,constructor.name,__proto__.x')(doc), { a: 1 });
  assert.equal(projector('_all')(doc), doc);
  assert.equal(projector(undefined)(doc), doc);
});

test('the pages draw the same from the device status fields they ask for', () => {
  const t0 = Date.UTC(2026, 11, 1);
  const run = (over) => ({
    algorithm: 'AUTO_ISF', runningDynamicIsf: true, bg: 120, eventualBG: 140, targetBG: 100, variable_sens: 80, sensitivityRatio: 1.1, IOB: 1.5, COB: 12,
    insulinReq: 0.4, rate: 1.2, duration: 30, units: 0.3, reason: 'COB: 12, Dev: 1; Eventual BG 7.8', predBGs: { IOB: [120, 125], ZT: [120, 118], UAM: [120, 130], COB: [120, 140] },
    consoleError: ['x'.repeat(500)], consoleLog: ['y'], deliverAt: '2026-12-01T00:00:00Z', timestamp: '2026-12-01T00:00:00Z', ...over,
  });
  const docs = [
    { openaps: { suggested: run(), enacted: run({ smb: 0.3, reason: 'enacted' }), iob: { iob: 1.4, basaliob: 0.1, time: 'x' } } },
    { openaps: { suggested: run({ IOB: undefined, reason: 'only suggested' }), iob: [{ iob: -0.2, activity: 1 }, { iob: 0.1 }] } },
    { openaps: { suggested: run({ algorithm: 'SMB' }), enacted: { reason: 'enacted without curves', bg: 111 } } },
    { openaps: { suggested: { COB: 3 }, enacted: { IOB: 0.7 } } },
    { loop: { iob: { iob: 2, timestamp: 'x' }, cob: { cob: 9 }, predicted: { values: [1, 2] } } },
    { openaps: {} },
    { pump: { reservoir: 100 }, uploaderBattery: 50 },
  ].map((d, i) => ({ identifier: `d${i}`, date: t0 + i * 300000, created_at: new Date(t0 + i * 300000).toISOString(), srvModified: t0, device: 'phone', ...d }));
  const slim = JSON.parse(JSON.stringify(docs.map(projector(DEVICESTATUS_FIELDS))));

  assert.ok(loopRuns(docs).length >= 3);
  assert.deepEqual(loopRuns(slim), loopRuns(docs));
  assert.deepEqual(iobSeries(slim), iobSeries(docs));
  assert.deepEqual(cobSeries(slim), cobSeries(docs));
  for (let n = 1; n <= docs.length; n++) assert.deepEqual(onBoard(slim.slice(0, n), t0 + 600000), onBoard(docs.slice(0, n), t0 + 600000));
  assert.doesNotMatch(JSON.stringify(slim), /console|deliverAt|reservoir/);
});
