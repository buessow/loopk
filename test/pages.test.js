// Opens every page in a real browser (Chrome, Edge or Chromium on this
// machine, or CHROME_PATH) over a made-up three days: each has to load
// without an error and show its data. Without a browser the tests are
// skipped, and say so. PAGES_SCREENSHOTS=<folder> keeps pictures of them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { signInUser } from '../src/web/session.js';
import { startServer } from './helpers.js';

const MIN = 60000;
const HOUR = 60 * MIN;
const now = Date.now();
const activity = now - 5 * HOUR; // at 50%, for 2 hours

/** A browser, or null. */
async function openBrowser () {
  const { CHROME_PATH } = process.env;
  // CI and containers run as root, where Chrome's sandbox does not work.
  const args = process.getuid?.() === 0 ? ['--no-sandbox'] : [];
  if (CHROME_PATH) return chromium.launch({ executablePath: CHROME_PATH, args });
  for (const channel of ['chrome', 'msedge', 'chromium']) {
    try {
      return await chromium.launch({ channel, args });
    } catch { /* not installed: the next */ }
  }
  return null;
}
const browser = await openBrowser();
const skip = browser ? false : 'no Chrome, Edge or Chromium found (set CHROME_PATH)';

const at = (time, value) => ({ time, timeAsSeconds: Number(time.slice(0, 2)) * 3600, value });
const json = (pct = 100) => ({
  units: 'mmol', dia: 5, timezone: 'UTC', basal: [at('00:00', pct / 100)], sens: [at('00:00', 500 / pct)],
  carbratio: [at('00:00', 1000 / pct)], target_low: [at('00:00', 5.5)], target_high: [at('00:00', 6.5)],
});

let s;
let signedIn;
let signedOut;

before(async () => {
  if (skip) return;
  s = await startServer();
  let n = 0;
  const insert = (collection, doc) => s.ctx.data.collection(collection).insert({
    identifier: `page-${n++}`, app: 'AAPS', device: 'phone', isValid: true, utcOffset: 0, srvCreated: doc.date, srvModified: doc.date, created_at: new Date(doc.date).toISOString(), ...doc,
  });
  const switchTo = (date, pct, ms) => insert('treatments', {
    eventType: 'Profile Switch', date, profile: 'P', percentage: pct, timeshift: 0, duration: Math.floor(ms / MIN), durationInMilliseconds: ms, profileJson: JSON.stringify(json()),
  });
  const effective = (date, pct) => insert('treatments', {
    eventType: 'Note', date, notes: 'P', originalProfileName: 'P', originalPercentage: pct, originalTimeshift: 0, profileJson: JSON.stringify(json(pct)),
  });
  await insert('profile', { date: now - 80 * HOUR, defaultProfile: 'P', units: 'mmol', store: { P: json() } });
  await switchTo(now - 78 * HOUR, 100, 0);
  await effective(now - 78 * HOUR + 3000, 100);
  await switchTo(activity, 50, 2 * HOUR);
  await effective(activity + 3000, 50);
  await effective(activity + 2 * HOUR, 100);
  const glucoseAt = (t) => Math.round(126 + 36 * Math.sin((now - t) / (2 * HOUR)));
  for (let t = now - 72 * HOUR; t <= now - MIN; t += 5 * MIN) await insert('entries', { type: 'sgv', date: t, sgv: glucoseAt(t), direction: 'Flat', device: 'G7' });
  for (let day = 0; day < 3; day++) {
    const t = now - day * 24 * HOUR - 7 * HOUR;
    await insert('treatments', { eventType: 'Meal Bolus', date: t, carbs: 40 });
    await insert('treatments', { eventType: 'Meal Bolus', date: t + MIN, insulin: 4 });
    await insert('treatments', { eventType: 'Correction Bolus', date: t + HOUR, insulin: 0.3, type: 'SMB', isSMB: true });
    await insert('heartrate', { date: t, beatsPerMinute: 70, duration: MIN });
  }
  for (let t = now - 8 * HOUR; t <= now - MIN; t += 5 * MIN) {
    const bg = glucoseAt(t);
    const run = {
      algorithm: 'SMB', runningDynamicIsf: false, bg, eventualBG: bg, targetBG: 108, insulinReq: 0, sensitivityRatio: 1, IOB: 1.2, COB: 8,
      reason: 'COB: 8, Dev: 0, BGI: 0, ISF: 5.0, CR: 10, Target: 6.0; no temp required', predBGs: { IOB: [bg, bg - 2, bg - 4] },
      deliverAt: new Date(t).toISOString(), timestamp: new Date(t).toISOString(),
    };
    await insert('devicestatus', { date: t, openaps: { suggested: run, iob: { iob: 1.2 } } });
  }

  const user = await signInUser(s.ctx.data, s.ctx.config, { email: 'admin@example.com' });
  const viewport = { width: 1200, height: 900 };
  signedOut = await browser.newContext({ viewport });
  signedIn = await browser.newContext({ viewport });
  await signedIn.addCookies([{ name: s.ctx.auth.sessionCookieName(), value: s.ctx.auth.signSession(user), url: s.url }]);
});
after(async () => {
  await browser?.close();
  await s?.close();
});

/**
 * Opens a page, runs `look(page)` and fails on what went wrong meanwhile:
 * exceptions, errors in the console, and requests to loopk that failed but
 * those `expected` matches ("401 /api/session"). Other hosts are not asked.
 */
async function visit (context, url, look, { expected = null } = {}) {
  const page = await context.newPage();
  const wrong = [];
  const ours = (address) => address.startsWith(s.url);
  await page.route((address) => !ours(address.href), (route) => route.abort());
  page.on('pageerror', (err) => wrong.push(`exception: ${err.stack || err}`));
  page.on('console', (m) => {
    // a request that failed is reported below, with its status
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) wrong.push(`console: ${m.text()}`);
  });
  page.on('response', (r) => {
    const line = `${r.status()} ${new URL(r.url()).pathname}`;
    if (r.status() >= 400 && ours(r.url()) && !expected?.test(line)) wrong.push(line);
  });
  page.setDefaultTimeout(20000);
  try {
    await page.goto(s.url + url);
    try {
      await look(page);
    } catch (err) {
      // a page can catch an error itself and say so in its status line
      const said = await page.locator('#status:visible, #error:visible, #syncText:visible').allInnerTexts().catch(() => []);
      throw new Error([`${url}: ${err.message}`, ...wrong, ...said.map((t) => `the page says: ${t}`)].join('\n'), { cause: err });
    }
    await page.waitForLoadState('networkidle');
    if (process.env.PAGES_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.PAGES_SCREENSHOTS, `${url.split('?')[0].slice(1) || 'glucose'}.png`) });
    assert.deepEqual(wrong, []);
  } finally {
    await page.close();
  }
}

const text = (page, selector) => page.locator(selector).innerText();
/** Waits until the element's text matches. */
const shows = (page, selector, pattern) => page.locator(selector).filter({ hasText: pattern }).first().waitFor();

test('the glucose page shows the numbers and the chart, and moves back in time', { skip }, async () => {
  await visit(signedIn, '/?duration=12h&show=pred,basal,loop', async (page) => {
    await shows(page, '#bgNow', /^\d+\.\d$/);
    // The activity ended 3 hours ago: the basal is the profile's again.
    await shows(page, '#basalNow', /1\.00/);
    await shows(page, '#iob', /1\.2/);
    await page.locator('#chartWrap svg path').first().waitFor({ state: 'attached' });
    const title = await text(page, '#rangeTitle');
    await page.locator('#earlier').click();
    await page.waitForFunction((before) => document.getElementById('rangeTitle').innerText !== before, title);
    await page.locator('#loading').waitFor({ state: 'hidden' });
    await page.locator('#ranges label', { hasText: '7d' }).click();
    await shows(page, '#rangeTitle', /7 days|–/);
    await page.locator('#chartWrap svg path').first().waitFor({ state: 'attached' });
  });
});

test('the reports page draws its widgets', { skip }, async () => {
  await visit(signedIn, '/reports', async (page) => {
    await page.locator('.grid-stack-item canvas').first().waitFor();
    await page.waitForFunction(() => !/Loading…|Not loaded/.test(document.getElementById('grid').innerText));
    assert.ok(await page.locator('.grid-stack-item').count() > 3);
  });
});

test('the profiles page lists the profile and draws it', { skip }, async () => {
  await visit(signedIn, '/profiles', async (page) => {
    await shows(page, '#profiles', /50\s?%/);
    await page.locator('#profiles .profile-toggle').first().click();
    await page.locator('#profiles canvas').first().waitFor();
  });
});

test('the simulate page decides a run and doses a period again, in its worker', { skip }, async () => {
  await visit(signedIn, `/simulate?run=${now - 2 * HOUR}`, async (page) => {
    await page.locator('#runAt').waitFor();
    await page.locator('#run').click();
    await page.locator('#runResult').waitFor();
    assert.match(await page.locator('#reasons').textContent(), /ISF: 5/);
    await page.locator('#runChart svg path').first().waitFor({ state: 'attached' });
    await page.locator('#mode label', { has: page.locator('input[value="period"]') }).click();
    await page.locator('#run').click();
    await page.locator('#periodResult').waitFor();
    assert.match(await text(page, '#periodTable'), /simulated/i);
    await page.locator('#periodChart svg path').first().waitFor({ state: 'attached' });
  });
});

test('the access page lists people and access tokens', { skip }, async () => {
  await s.ctx.auth.createSubject({ name: 'test-phone', canWrite: true });
  await visit(signedIn, '/admin', async (page) => {
    await shows(page, '#tokens', /test-phone/);
    await shows(page, '#users', /admin@example\.com/);
    assert.equal(await page.locator('#error').isVisible(), false);
  });
});

test('signed out, the glucose page leads to the sign-in page', { skip }, async () => {
  await visit(signedOut, '/', async (page) => {
    await page.waitForURL('**/login');
    await page.locator('#google').waitFor();
  }, { expected: /^401 / });
});
