// Documents of the Nightscout API (APIv3) for the glucose chart, through
// the browser cache (browser-cache.js) where it has them.

import { cacheRange, cachedRange } from './browser-cache.js';
import { request } from './local.js';
import { isPermanentSwitch, switchesInEffect } from './model.js';

export const PAGE = 1000;
export const ENTRY_FIELDS = 'identifier,date,srvModified,sgv,direction,type,device';
export const HEARTRATE_FIELDS = 'identifier,date,srvModified,beatsPerMinute';
// What the chart needs of a treatment; profile switches add their profile.
export const TREATMENT_FIELDS = 'identifier,date,created_at,srvModified,eventType,type,isSMB,insulin,carbs,glucose,units,'
  + 'duration,durationInMilliseconds,absolute,rate,percent,profile,profileJson,percentage,timeshift';
// What the page reads of a loop run (loopruns.js) and of the insulin and carbs
// on board (model.js): less than half of the device status, the rest is mostly
// the algorithm's console output.
const RUN_FIELDS = ['algorithm', 'runningDynamicIsf', 'bg', 'eventualBG', 'targetBG', 'variable_sens', 'sensitivityRatio', 'IOB', 'COB',
  'insulinReq', 'rate', 'duration', 'units', 'smb', 'reason', 'predBGs'];
export const DEVICESTATUS_FIELDS = ['identifier', 'date', 'created_at', 'srvModified', 'openaps.iob.iob',
  ...['suggested', 'enacted'].flatMap((run) => RUN_FIELDS.map((f) => `openaps.${run}.${f}`)), 'loop.iob.iob', 'loop.cob.cob'].join(',');
/** The fields of each collection the pages read, in searches and in the changes since. */
export const FIELDS = { entries: ENTRY_FIELDS, treatments: TREATMENT_FIELDS, devicestatus: DEVICESTATUS_FIELDS, heartrate: HEARTRATE_FIELDS };

export async function api (path) {
  const res = await request(path, { credentials: 'same-origin' });
  if (res.status === 401) {
    location.href = '/login';
    throw new Error('signed out');
  }
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  const body = await res.json();
  return body.result ?? body;
}

/**
 * All documents of a collection with `field` in [from, to), fetched in pages
 * of PAGE sorted by that field. `field` is `date` (epoch ms) or `created_at` (ISO).
 */
export async function fetchRange (col, field, from, to, query = '') {
  const cached = await cachedRange(col, field, from, to).catch(() => null);
  if (cached) return cached;

  const value = (t) => (field === 'date' ? t : new Date(t).toISOString());
  const docs = new Map();
  let cursor = value(from);
  for (;;) {
    const upper = to != null ? `&${field}$lt=${encodeURIComponent(value(to))}` : '';
    const page = await api(`/api/v3/${col}?${field}$gte=${encodeURIComponent(cursor)}${upper}&sort=${field}&limit=${PAGE}${query}`);
    const before = docs.size;
    for (const d of page) docs.set(d.identifier, d);
    if (page.length < PAGE || docs.size === before) break;
    // Continue from the last value; documents sharing it are deduplicated.
    cursor = page[page.length - 1][field];
  }
  const result = [...docs.values()];
  // IndexedDB is an optional progressive enhancement: a full/quota-restricted
  // cache must never prevent the dashboard from loading from the API.
  await cacheRange(col, result, from, to).catch(() => {});
  return result;
}

/**
 * The profile switches before `t` that set the profile at the start of loaded
 * data: the latest and, if that is a temporary one, the permanent one it goes
 * back to (none found: the default profile). Oldest first.
 */
export async function fetchSwitchesBefore (t) {
  const before = `created_at$lt=${new Date(t).toISOString()}&sort$desc=created_at`;
  const latest = await api(`/api/v3/treatments?eventType$re=Profile%20Switch$&${before}&limit=1`);
  if (!latest.length || latest[0].eventType !== 'Profile Switch' || isPermanentSwitch(latest[0])) return latest;
  // Those cancelled within their first minute have a duration of 0 too.
  const untilNext = await api(`/api/v3/treatments?eventType=Profile%20Switch&duration=0&${before}&limit=20`);
  return switchesInEffect([...untilNext, ...latest]);
}
