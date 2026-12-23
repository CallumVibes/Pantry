/*
 * What the app leaves on the device, and whether it still works offline.
 *
 * Two things neither the pure-logic suite nor browser-sync.mjs can reach:
 *
 *   removeHousehold -- the fix for a privacy leak, where removing a list left
 *   its decrypted snapshot behind in IndexedDB. Until now it had no test at
 *   all, and its cleanup is wrapped in a bare `catch {}`: if anything in it
 *   throws, the list stays on the device and nothing reports it. A silent
 *   failure looks exactly like success, so the only way to know is to open
 *   the store and look.
 *
 *   the service worker -- four cache-version bumps in three days, none of it
 *   ever exercised. Only asserted against the source.
 *
 *   npm i -D playwright && npx playwright install --with-deps chromium
 *   node tests/browser-storage.mjs
 */
import assert from 'node:assert/strict';
import {
  serve, until, mounted, newDevice, addItem, startList, reporter, loadPlaywright,
} from './browser-helpers.mjs';

const chromium = await loadPlaywright();
const { check, done } = reporter();

// Read the decrypted snapshot store directly -- this is the whole point.
// Passed as a real function, not a string: Node's evaluate() returns a
// function-shaped string rather than calling it, which is how the first run
// of this file got `undefined` back from every one of these.
const snapshots = (pg) => pg.evaluate(async () => {
  const db = await new Promise((r) => { const q = indexedDB.open('shoppinglist'); q.onsuccess = () => r(q.result); });
  const rows = await new Promise((r) => { const q = db.transaction('lists').objectStore('lists').getAll(); q.onsuccess = () => r(q.result); });
  const keys = await new Promise((r) => { const q = db.transaction('lists').objectStore('lists').getAllKeys(); q.onsuccess = () => r(q.result); });
  return { count: keys.length, keys, blob: JSON.stringify(rows) };
});

const openSheet = async (pg) => {
  await pg.locator('.brand').click();
  await until('the list sheet', async () => (await pg.locator('.hh').count()) > 0);
};

/** Add a further household and put one item in it. */
async function addHousehold(pg, item) {
  await openSheet(pg);
  await pg.locator('text=Add a new list').click();
  await until('the new list to open', async () => (await pg.locator('.add input').count()) > 0
    && (await pg.locator('.row .name').count()) === 0);
  await addItem(pg, item);
}

/** Remove a household by its displayed name, through the confirm step. */
async function removeHousehold(pg, name) {
  await openSheet(pg);
  const row = pg.locator('.hh').filter({ has: pg.getByText(name, { exact: true }) }).first();
  await row.locator('.hh-del').click();
  await until('the confirm button', async () => (await pg.locator('.hh-confirm').count()) > 0);
  await pg.locator('.hh-confirm').first().click();
}

const site = await serve();
const browser = await chromium.launch();

console.log('\nremoving a list takes its data off the device');

await check('removing the list you are on leaves no trace of it', async () => {
  const pg = await newDevice(browser, site.origin);
  await startList(pg);                      // "New list"
  await addItem(pg, 'Baklava');
  await addHousehold(pg, 'Piping bag');     // "New list 2", now active
  assert.equal((await snapshots(pg)).count, 2, 'both lists should be cached');

  await removeHousehold(pg, 'New list 2');
  await until('the snapshot to be dropped', async () => (await snapshots(pg)).count === 1);
  const after = await snapshots(pg);
  assert.ok(!after.blob.includes('Piping bag'), 'the removed list is still on the device');
  assert.ok(after.blob.includes('Baklava'), 'the list that was kept should survive');
  await pg.ctx.close();
});

await check('removing a list you are not on leaves the one you are on alone', async () => {
  const pg = await newDevice(browser, site.origin);
  await startList(pg);
  await addItem(pg, 'Baklava');
  await addHousehold(pg, 'Piping bag');

  await removeHousehold(pg, 'New list');    // the one not in use
  await until('the snapshot to be dropped', async () => (await snapshots(pg)).count === 1);
  const after = await snapshots(pg);
  assert.ok(!after.blob.includes('Baklava'), 'the removed list is still on the device');
  assert.ok(after.blob.includes('Piping bag'), 'the active list should be untouched');
  assert.ok((await pg.locator('.add input').count()) > 0, 'the app should still be usable');
  await pg.ctx.close();
});

await check('removing the last list clears the device and returns to the welcome screen', async () => {
  const pg = await newDevice(browser, site.origin);
  await startList(pg);
  await addItem(pg, 'Onion');

  await removeHousehold(pg, 'New list');
  await until('every snapshot to be dropped', async () => (await snapshots(pg)).count === 0);
  const after = await snapshots(pg);
  assert.ok(!after.blob.includes('Onion'), 'nothing of the list may remain');
  await until('the welcome screen', async () => (await pg.locator('text=Start the list').count()) > 0);
  await pg.ctx.close();
});

await check('a removed list does not come back after a reload', async () => {
  const pg = await newDevice(browser, site.origin);
  await startList(pg);
  await addItem(pg, 'Baklava');
  await addHousehold(pg, 'Piping bag');
  await removeHousehold(pg, 'New list 2');
  await until('the snapshot to be dropped', async () => (await snapshots(pg)).count === 1);
  await pg.reload(); await mounted(pg);
  const after = await snapshots(pg);
  assert.equal(after.count, 1, 'a reload must not resurrect the snapshot');
  assert.ok(!after.blob.includes('Piping bag'));
  await pg.ctx.close();
});

console.log('\nthe lazy bundles load only when they are wanted');

await check('the QR generator is not fetched at startup', async () => {
  const asked = [];
  const pg = await newDevice(browser, site.origin);
  pg.on('request', (r) => asked.push(new URL(r.url()).pathname));
  await startList(pg);
  await addItem(pg, 'Oat milk');
  assert.ok(!asked.includes('/vendor/qrcode.js'),
    'qrcode.js was requested before the share sheet was opened');
  pg.__asked = asked;
  globalThis.__sharePage = pg;
});

await check('opening the share sheet fetches it and draws a real QR', async () => {
  const pg = globalThis.__sharePage;
  // The header button specifically: a "save this link" banner can also be on
  // screen with its own Share button, and the open sheet adds a third match.
  await pg.locator('button.share').click();
  await until('a QR image with pixels in it', async () => {
    const img = await pg.$$eval('img', (els) => els
      .map((e) => ({ src: (e.src || '').slice(0, 15), w: e.naturalWidth }))
      .find((e) => e.src.startsWith('data:image')));
    return !!img && img.w > 100;
  });
  assert.ok(pg.__asked.includes('/vendor/qrcode.js'),
    'the share sheet drew a QR without ever fetching the generator');
  await pg.ctx.close();
});

console.log('\nthe service worker');

const sw = await newDevice(browser, site.origin);

await check('it registers and activates', async () => {
  const reg = await sw.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration();
    if (!r) return { registered: false };
    await navigator.serviceWorker.ready;
    return { registered: true, active: !!r.active, scope: new URL(r.scope).pathname };
  });
  assert.equal(reg.registered, true, 'no service worker registered');
  assert.equal(reg.active, true, 'the worker never activated');
  assert.equal(reg.scope, '/', 'the worker should control the whole origin');
});

await check('the precached shell holds the app and its vendored dependencies', async () => {
  const cached = await sw.evaluate(async () => {
    const names = await caches.keys();
    const out = {};
    for (const n of names) out[n] = (await (await caches.open(n)).keys()).map((r) => new URL(r.url).pathname);
    return out;
  });
  const names = Object.keys(cached);
  assert.equal(names.length, 1, `expected one cache, found ${JSON.stringify(names)}`);
  assert.match(names[0], /^shell-v\d+$/, 'the cache should be named for its version');
  const paths = cached[names[0]];
  for (const want of ['/vendor/deps.js', '/vendor/jsqr.js', '/manifest.webmanifest'])
    assert.ok(paths.includes(want), `${want} is not precached — it would fail offline`);
  assert.ok(paths.some((p) => p === '/' || p.endsWith('index.html')), 'the app itself is not precached');
});

await check('the app still loads with the network cut', async () => {
  await sw.ctx.setOffline(true);
  try {
    await sw.reload({ waitUntil: 'load' });
    await sw.waitForFunction(() => window.__booted === true, null, { timeout: 30_000 });
    const body = await sw.innerText('body');
    assert.ok(body.length > 0, 'the page rendered nothing offline');
    assert.ok(!/Start the list/.test(body) || body.includes('shopping list'),
      'offline should still render a real screen');
  } finally { await sw.ctx.setOffline(false); }
});

await check('no page errors anywhere in this run', () => {
  assert.deepEqual(sw.errors, []);
});

await browser.close(); await site.close();
done();
