// Compares the profile loopk has at each loop run with the carb ratio and
// ISF that run's reason says AAPS dosed with (src/analysis/profilecheck.js),
// over real data. Run it now and then, and after changing how profiles or
// profile switches are read. Exits with 1 if they differ.
//
//   npm run check:profile -- [--days 7] [--to 2026-12-22T00:00+01:00]
//
// It reads the database in DATABASE_URL (.env), or, with --url, a loopk or
// Nightscout server, with the read access token in LOOPK_TOKEN:
//
//   LOOPK_TOKEN=… npm run check:profile -- --url https://loopk.example
//
// It runs this checkout's code either way, so it can check a change before
// the deploy.

import { parseArgs } from 'node:util';
import { checkProfile } from '../src/analysis/profilecheck.js';
import { createDataSource } from '../src/data/index.js';
import { nightscoutSource } from '../src/data/nightscout/index.js';

const DAY = 24 * 3600000;
const { values: args } = parseArgs({
  options: { days: { type: 'string', default: '7' }, to: { type: 'string' }, url: { type: 'string' } },
});
const fail = (message) => {
  console.error(message);
  process.exit(2);
};
const to = args.to ? Date.parse(args.to) : Date.now();
const days = Number(args.days);
if (!Number.isFinite(to)) fail(`Not a time: --to ${args.to}`);
if (!(days > 0)) fail(`Not a number of days: --days ${args.days}`);
if (args.url && !process.env.LOOPK_TOKEN) fail('Set LOOPK_TOKEN to a read access token of that server');
if (!args.url && !process.env.DATABASE_URL) fail('DATABASE_URL is not set: use .env, or --url with LOOPK_TOKEN');

const data = args.url
  ? await nightscoutSource({ url: args.url, token: process.env.LOOPK_TOKEN })
  : await createDataSource({ databaseUrl: process.env.DATABASE_URL });
const time = (t) => new Date(t).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' });
try {
  const { runs, compared, differences } = await checkProfile(data, { from: to - days * DAY, to });
  console.log(`${compared} of ${runs} loop runs from ${time(to - days * DAY)} to ${time(to)} name the profile they used.`);
  for (const d of differences) console.log(`  ${time(d.from)} to ${time(d.to)} (${d.runs} runs): ${d.what} ${d.loopk} in loopk, ${d.aaps} in AAPS`);
  if (differences.length) process.exitCode = 1;
  else if (compared) console.log('loopk has the same profile for all of them.');
  else {
    console.log('Nothing to compare.');
    process.exitCode = 2;
  }
} finally {
  await data.close();
}
