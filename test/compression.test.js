// Answers are compressed for clients that ask for it: on a slow connection
// the size of the device status decides how long the glucose page takes.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { startServer, tokenFor } from './helpers.js';

const t0 = Date.UTC(2026, 11, 1);
let s;
let auth;

before(async () => {
  s = await startServer();
  auth = { Authorization: `Bearer ${(await tokenFor(s.ctx, 'page', { canWrite: false })).jwt}` };
  await s.ctx.data.collection('devicestatus').bulkUpsert(Array.from({ length: 50 }, (_, i) => ({
    identifier: `d${i}`, date: t0 + i * 300000, created_at: new Date(t0 + i * 300000).toISOString(), srvCreated: t0, srvModified: t0 + i, device: 'phone', app: 'AAPS',
    openaps: { suggested: { bg: 100 + i, reason: 'COB: 0, Dev: 0, BGI: 0, ISF: 5, CR: 9, Target: 6; no change', consoleError: ['Autosens ratio: 1.0', 'SMB enabled'] } },
  })));
});
after(() => s.close());

/** The answer as it is sent: { headers, body } with body still compressed. */
const get = (path, headers) => new Promise((resolve, reject) => {
  http.get(`${s.url}${path}`, { headers: { ...auth, ...headers } }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c)).on('error', reject).on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
  }).on('error', reject);
});

test('documents and page files are compressed for clients that accept it', async () => {
  for (const path of ['/api/v3/devicestatus?limit=1000', `/api/v3/devicestatus/history/${t0 - 1}`, '/app.js']) {
    const plain = await get(path);
    assert.equal(plain.headers['content-encoding'], undefined, path);
    const zipped = await get(path, { 'Accept-Encoding': 'gzip' });
    assert.equal(zipped.headers['content-encoding'], 'gzip', path);
    assert.ok(zipped.body.length * 2 < plain.body.length, `${path}: ${zipped.body.length} of ${plain.body.length} bytes`);
    assert.deepEqual(gunzipSync(zipped.body), plain.body, path);
    // the sync cursor of APIv3 clients
    assert.equal(zipped.headers.etag, plain.headers.etag, path);
  }
});
