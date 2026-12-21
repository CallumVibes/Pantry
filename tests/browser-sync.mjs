/*
 * Two browsers, one household, one relay -- the sync path end to end.
 *
 * Everything else in tests/ is pure logic: states merged in process, nothing
 * rendered, no wire crossed. This file drives the real app in two separate
 * browser profiles against the relay in tests/mock-relay.mjs, so the parts
 * that only exist at runtime get exercised -- encryption, publishing,
 * subscriptions, IndexedDB, and merging an event that genuinely arrived on a
 * socket.
 *
 * The relay is in-process and dependency-free, so these run in a few seconds,
 * are deterministic, and never touch anyone else's infrastructure. The only
 * change made to the app under test is the relay list.
 *
 * Deliberately not named *.test.mjs: tests/run.sh globs that pattern, and
 * this needs Playwright, which that suite does not. It skips cleanly when
 * Playwright is absent and runs in CI, where it is installed:
 *
 *   npm i -D playwright && npx playwright install --with-deps chromium
 *   node tests/browser-sync.mjs
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';
import assert from 'node:assert/strict';
import { startMockRelay } from './mock-relay.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let chromium;
try { ({ chromium } = await import('playwright')); }
catch {
  console.log('\n  skipped: Playwright is not installed.');
  console.log('  npm i -D playwright && npx playwright install --with-deps chromium\n');
  process.exit(0);
}

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

/* ---- serve the app, pointed at the mock relay -------------------------- */
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

function serve(relayUrl) {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url.split('?')[0]);
    const file = join(root, path === '/' ? 'index.html' : path);
    if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404); return res.end(); }
    let body = readFileSync(file);
    if (file.endsWith('index.html')) {
      const before = body.toString('utf8');
      const after = before.replace(/const DEFAULT_RELAYS = \[[^\]]*\]/,
        `const DEFAULT_RELAYS = ['${relayUrl}']`);
      if (after === before) throw new Error('could not point DEFAULT_RELAYS at the mock relay');
      body = Buffer.from(after, 'utf8');
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
    res.end(body);
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((d) => server.close(d)),
  })));
}

/* ---- driving the app --------------------------------------------------- */
// The app's own storage, so the test reads the household key the way the app
// wrote it rather than guessing.
const READ_SK = `async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('shoppinglist'); q.onsuccess = () => r(q.result); });
  const hh = await new Promise((r) => { const q = db.transaction('meta').objectStore('meta').get('households'); q.onsuccess = () => r(q.result); });
  return hh[0].sk;
}`;

/* Wait for a condition rather than for a duration. A fixed sleep passes on a
 * quiet machine and fails on a busy one, which is exactly how the first run of
 * this file behaved: green on a PR, red on main minutes later. */
async function until(label, fn, { timeout = 20_000, every = 200 } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    try { if (await fn()) return; } catch (e) { last = e; }
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeout}ms waiting for ${label}`
        + (last ? ` (last error: ${last.message})` : ''));
    }
    await new Promise((r) => setTimeout(r, every));
  }
}

/* The app has mounted when the boot screen is gone, not after N milliseconds. */
const mounted = (pg) => pg.waitForFunction(
  () => window.__booted === true && !document.querySelector('.boot'), null, { timeout: 30_000 });

async function newDevice(browser, origin, hash = '') {
  const ctx = await browser.newContext();          // its own storage, like a second phone
  const pg = await ctx.newPage();
  pg.errors = [];
  pg.on('pageerror', (e) => pg.errors.push(String(e)));
  await pg.goto(origin + '/index.html' + hash, { waitUntil: 'load' });
  await mounted(pg);
  return pg;
}

async function addItem(pg, name) {
  await pg.locator('input').first().fill(name);
  await pg.keyboard.press('Enter');
  await until(`"${name}" to appear on the device that added it`,
    async () => (await items(pg)).includes(name));
}

const items = (pg) => pg.$$eval('.row .name', (els) => els.map((e) => e.textContent.trim()));

/* Sync is asynchronous and the app also refreshes on reload, so poll for the
 * expected state and nudge with a reload rather than guessing a duration. */
async function untilSynced(pg, label, fn, tries = 6) {
  for (let i = 0; i < tries; i++) {
    try { return await until(label, fn, { timeout: 4000 }); } catch (e) { if (i === tries - 1) throw e; }
    await pg.reload(); await mounted(pg);
  }
}

const shareHash = async (pg) => '#k=' + await pg.evaluate(`(async () => {
  const sk = await (${READ_SK})();
  const { nip19 } = await import('./vendor/deps.js');
  return nip19.nsecEncode(Uint8Array.from(sk.match(/../g).map((h) => parseInt(h, 16))));
})()`);

/* Decrypt what the relay is holding, with the app's own crypto and key. */
const decryptStored = (pg, content) => pg.evaluate(`(async () => {
  const sk = Uint8Array.from((await (${READ_SK})()).match(/../g).map((h) => parseInt(h, 16)));
  const m = await import('./vendor/deps.js');
  const ck = m.nip44v2.utils.getConversationKey(sk, m.getPublicKey(sk));
  return JSON.parse(m.nip44v2.decrypt(${JSON.stringify(content)}, ck));
})()`);

/* ---- the run ----------------------------------------------------------- */
const relay = await startMockRelay();
const site = await serve(relay.url);
const browser = await chromium.launch();
const newest = () => [...relay.stored.values()].sort((a, b) => b.created_at - a.created_at)[0];

console.log('\ntwo devices, one household, through a relay');

const A = await newDevice(browser, site.origin);
await A.locator('text=Start the list').click();      // auto-waits for the control
await until('the list screen', async () => A.locator('.add input').count().then((n) => n > 0));
await addItem(A, 'Oat milk');
const B = await newDevice(browser, site.origin, await shareHash(A));

await check('a second device joining by link sees the first device\u2019s list', async () => {
  await untilSynced(B, 'Oat milk on B', async () => (await items(B)).includes('Oat milk'));
});

await check('an item added on the second device reaches the first', async () => {
  await addItem(B, 'Baklava');
  await untilSynced(A, 'Baklava on A', async () => (await items(A)).includes('Baklava'));
});

await check('concurrent adds on both devices both survive', async () => {
  await Promise.all([addItem(A, 'Celery'), addItem(B, 'Mushroom')]);
  const both = (pg) => async () => {
    const got = (await items(pg)).filter((n) => n === 'Celery' || n === 'Mushroom').sort();
    return got.length === 2;
  };
  await untilSynced(A, 'both items on A', both(A));
  await untilSynced(B, 'both items on B', both(B));
  const a = (await items(A)).filter((n) => n === 'Celery' || n === 'Mushroom').sort();
  const b = (await items(B)).filter((n) => n === 'Celery' || n === 'Mushroom').sort();
  assert.deepEqual(a, ['Celery', 'Mushroom'], `A has ${JSON.stringify(a)}`);
  assert.deepEqual(a, b, 'both devices must agree');
});

console.log('\nwhat the relay is actually holding');

await check('no item name ever reaches the relay', () => {
  const blob = JSON.stringify(relay.events);
  for (const s of ['Oat milk', 'Baklava', 'Celery', 'Mushroom'])
    assert.ok(!blob.includes(s), `"${s}" reached the relay in clear`);
  assert.ok(relay.events.length > 0, 'the relay should have received something');
});

await check('every event is kind 30078 carrying only a d tag', () => {
  for (const ev of relay.events) {
    assert.equal(ev.kind, 30078);
    assert.equal(ev.tags.length, 1, `unexpected tags: ${JSON.stringify(ev.tags)}`);
    assert.equal(ev.tags[0][0], 'd');
  }
});

await check('a deleted item travels as a slim tombstone, not a whole item', async () => {
  await A.locator('.row', { hasText: 'Baklava' }).locator('.del').click();
  await until('Baklava to leave the list', async () => !(await items(A)).includes('Baklava'));
  await until('the deletion to reach the relay', async () => {
    const st = await decryptStored(A, newest().content);
    return Object.values(st.items).some((i) => i.deleted?.v);
  });
  const state = await decryptStored(A, newest().content);
  const tombs = Object.values(state.items).filter((i) => i.deleted?.v);
  assert.equal(tombs.length, 1, 'there should be exactly one tombstone');
  assert.deepEqual(Object.keys(tombs[0]).sort(), ['born', 'deleted', 'id'],
    `a tombstone must carry nothing else, got ${JSON.stringify(Object.keys(tombs[0]))}`);
  // And the saving is real: a live item still carries its full register set.
  const live = Object.values(state.items).find((i) => !i.deleted?.v);
  assert.ok(Object.keys(live).length > 5, 'a live item should still be whole');
});

console.log('\nwhen the relay goes away');

await check('an edit made while the relay is dark arrives once it is back', async () => {
  relay.setOffline(true);
  await addItem(A, 'Piping bag');                    // lands locally, cannot reach the relay
  relay.setOffline(false);
  await untilSynced(A, 'Piping bag to reach the relay', async () => {
    const st = await decryptStored(A, newest().content);
    return Object.values(st.items).some((i) => i.name?.v === 'Piping bag');
  });
});

await check('neither device threw an error for the whole run', () => {
  assert.deepEqual([...A.errors, ...B.errors], []);
});

await browser.close(); await site.close(); await relay.close();
console.log(failures ? `\n${failures} failing\n` : '\nall passing\n');
process.exit(failures ? 1 : 0);
