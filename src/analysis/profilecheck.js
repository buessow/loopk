// Checks loopk's profile against AAPS's own word: each loop run's reason
// names the carb ratio and ISF it dosed with ("ISF: 5.1, CR: 9.15"), which
// the profile in effect and the profile timeline of the reports and the
// forecast (src/predict/grid.js) have to give, too. scripts/check-profile.js
// runs it over real data.

import { profileEvents } from '../predict/grid.js';
import { blockValue, secondsFromMidnight } from '../oref/profile.js';
import { profileAt } from './context.js';
import { uniqueRuns } from './guide.js';

const MIN = 60000;
const MGDL_PER_MMOL = 18;
// The reason rounds the carb ratio to 0.01 and the ISF to 0.1.
const CLOSE = 0.02;
const ISF_ROUNDING = 0.06;
// A run can start before a switch and be uploaded after it: a difference counts from this many runs in a row.
const IN_A_ROW = 2;

const ms = (d) => new Date(d).getTime();
const close = (a, b, slack = 0) => Math.abs(a - b) <= b * CLOSE + slack;

/** The ISF and carb ratio a reason names: { isf, carbRatio }, null where it does not. */
export function reasonProfile (reason) {
  const value = (name) => {
    const m = new RegExp(`\\b${name}: (\\d+(?:\\.\\d+)?)`).exec(reason || '');
    return m && Number(m[1]) > 0 ? Number(m[1]) : null;
  };
  return { isf: value('ISF'), carbRatio: value('CR') };
}

/** The carb ratio and ISF of a profile (profileAt) at `t`, its percentage applied. */
function valuesAt (p, t) {
  const shift = p.effective ? 0 : (p.timeshift ?? 0) * 60 * MIN;
  const seconds = secondsFromMidnight(t + shift, p.timezone || 'UTC');
  const at = (list) => (list?.length ? blockValue(list, seconds) * 100 / (p.percentage ?? 100) : null);
  return { carbRatio: at(p.schedules?.carbratio), isf: at(p.schedules?.sens) };
}

/**
 * The runs in [from, to) whose profile loopk has otherwise than AAPS did:
 * { runs, compared (those naming a carb ratio), differences }, differences
 * per stretch of runs as { from, to (ms), runs, what, loopk, aaps }. `what`:
 * - "carb ratio" and "ISF": of the profile in effect (get_profile). The ISF
 *   only of runs that take it from the profile and the sensitivity ratio;
 * - "percentage": of the profile timeline.
 */
export async function checkProfile (data, { from, to }) {
  const runs = uniqueRuns((await data.loop.runs(from, to)).map((r) => ({ ...r, date: ms(r.date) })));
  const treatments = await data.treatments.forModel(from, to);
  const events = profileEvents(treatments.profileSwitches, treatments.profileStores);
  const open = new Map();
  const found = [];
  let compared = 0;
  const note = (what, t, differs, loopk, aaps) => {
    const last = open.get(what);
    if (!differs) {
      open.delete(what);
    } else if (last && last.loopk === loopk) {
      Object.assign(last, { to: t, runs: last.runs + 1 });
    } else {
      const difference = { from: t, to: t, runs: 1, what, loopk, aaps };
      open.set(what, difference);
      found.push(difference);
    }
  };
  const round = (v) => Math.round(v * 100) / 100;

  for (const run of runs) {
    const t = run.date;
    const aaps = reasonProfile(run.reason);
    if (aaps.carbRatio == null) continue;
    const p = await profileAt(data, t);
    if (!p) continue;
    compared++;
    const loopk = valuesAt(p, t);
    if (loopk.carbRatio != null) {
      note('carb ratio', t, !close(aaps.carbRatio, loopk.carbRatio), round(loopk.carbRatio), aaps.carbRatio);
      const event = events.findLast((e) => e.start <= Math.floor(t / MIN));
      // The profile's carb ratio at 100% over the one AAPS used.
      const pct = loopk.carbRatio * (p.percentage ?? 100) / aaps.carbRatio;
      if (event) note('percentage', t, !close(event.pct, pct), event.pct, Math.round(pct));
    }
    if (loopk.isf != null && aaps.isf != null && run.algorithm === 'SMB' && run.dynamic_isf === false && run.sensitivity_ratio > 0) {
      const ratio = run.sensitivity_ratio;
      // The reason is in AAPS's units, which need not be the profile's.
      const same = [1, MGDL_PER_MMOL, 1 / MGDL_PER_MMOL].some((f) => close(aaps.isf * ratio * f, loopk.isf, ISF_ROUNDING * ratio * f));
      note('ISF', t, !same, round(loopk.isf), round(aaps.isf * ratio));
    }
  }
  return { runs: runs.length, compared, differences: found.filter((d) => d.runs >= IN_A_ROW) };
}
