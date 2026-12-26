// The profile in effect at a time, for the MCP tools.

const ms = (d) => (d == null ? null : new Date(d).getTime());

/** Schedules of an effective switch, which have its percentage applied, back at 100%. */
function unscaled (schedules, percentage) {
  const f = (percentage ?? 100) / 100;
  const by = { basal: 1 / f, sens: f, carbratio: f };
  return Object.fromEntries(Object.entries(schedules || {}).map(([kind, list]) => (
    [kind, by[kind] ? list.map(([seconds, v]) => [seconds, Math.round(v * by[kind] * 1e4) / 1e4]) : list])));
}

/**
 * The profile in effect at `t` (ms): that of the profile switch in effect,
 * its schedules at 100%, else the default profile of the newest stored profile.
 * { date, name, dia, units, timezone, percentage?, timeshift?, schedules, effective?, source } or null.
 * An `effective` switch has its time shift applied to the schedules.
 */
export async function profileAt (data, t) {
  const [switched, stored] = await Promise.all([data.profiles.switchedAt(t), data.profiles.storedAt(t)]);
  const profile = switched || stored || null;
  if (switched?.effective) profile.schedules = unscaled(switched.schedules, switched.percentage);
  return profile && { ...profile, date: ms(profile.date), source: switched ? 'profile switch' : 'stored profile' };
}
