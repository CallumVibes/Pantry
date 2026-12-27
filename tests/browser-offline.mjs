/*
 * Offline behaviour, in a real browser. Needs Playwright, like browser-sync.mjs.
 *
 *   1. an app shell that only half-downloaded must not replace a working one
 *   2. the app opens from cache with no network, and offline edits survive
 *   3. a network that accepts the connection and never answers (shop wifi)
 *      must not leave the user looking at a blank screen
 *   4. iOS drops an installed app's IndexedDB connection while it is in the
 *      background; the next edit must still reach the disk
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { root, until, mounted, items, loadPlaywright } from './browser-helpers.mjs';

const chromium = await loadPlaywright();

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json' };
let mode = 'ok';       // ok | hang | partial
let swSuffix = '';     // changes sw.js bytes, so the browser sees an update
const server = createServer((req, res) => {
  const path = decodeURIComponent(req.url.split('?')[0]);
  if (mode === 'hang') return;                       // accept, never answer
  const name = path === '/' ? 'index.html' : path.slice(1);
  if (mode === 'partial' && name !== 'sw.js') { res.writeHead(503); return res.end(); }
  const file = join(root, name);
  if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404); return res.end(); }
  let body = readFileSync(file);
  if (name === 'index.html') body = body.toString().replace(/const DEFAULT_RELAYS = \[[^\]]*\]/,
    "const DEFAULT_RELAYS = ['ws://127.0.0.1:9']");
  if (name === 'sw.js') body = body.toString().replace(/(CACHE_VERSION = '[^']*)'/, `$1${swSuffix}'`);
  res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream',
    'cache-control': 'no-store' });
  res.end(body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
let failed = 0;

async function installed() {
  mode = 'ok'; swSuffix = '';
  const ctx = await browser.newContext();
  const pg = await ctx.newPage();
  await pg.goto(origin + '/'); await mounted(pg);
  await pg.evaluate(() => navigator.serviceWorker.ready);
  await until('the worker to control the page', () => pg.evaluate(() => !!navigator.serviceWorker.controller));
  await pg.getByRole('button', { name: /start/i }).first().click();
  await pg.waitForSelector('.status');
  await pg.keyboard.press('Escape');
  return { ctx, pg };
}
const add = async (pg, name) => {
  const box = pg.locator('form input').first();
  await box.fill(name); await box.press('Enter');
  await until(`"${name}" on screen`, async () => (await items(pg)).includes(name));
  await pg.waitForTimeout(300);
};
async function check(name, fn) {
  const d = await installed();
  try { await fn(d); console.log('ok   ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + String(e.message).split('\n')[0]); }
  await d.ctx.close();
}
const reopen = async (pg, ms = 7000) => {
  await pg.goto(origin + '/', { waitUntil: 'commit', timeout: ms });
  await pg.waitForSelector('.status', { timeout: ms });
};

await check('opens offline and keeps an offline edit', async ({ ctx, pg }) => {
  await ctx.setOffline(true);
  await add(pg, 'Oat milk');
  await reopen(pg);
  await until('the item after reopening', async () => (await items(pg)).includes('Oat milk'), { timeout: 5000 });
  await until('an honest offline label', async () =>
    /offline/.test(await pg.textContent('.status')), { timeout: 15000 });
});
await check('a half-downloaded update leaves the working version alone', async ({ ctx, pg }) => {
  mode = 'partial'; swSuffix = '-next';
  await pg.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); await r.update().catch(() => {}); });
  await pg.waitForTimeout(1500);
  await reopen(pg);                 // the server is still answering 503
  await ctx.setOffline(true);
  await reopen(pg);
});
await check('opens from cache when the network hangs', async ({ pg }) => {
  mode = 'hang';
  await reopen(pg);
});
await check('an edit after a dropped database connection is saved', async ({ ctx, pg }) => {
  await ctx.setOffline(true);
  await pg.evaluate(() => {     // what iOS does on resume: every use of the old handle throws
    const real = IDBDatabase.prototype.transaction; const dead = new WeakSet(); let armed = true;
    IDBDatabase.prototype.transaction = function (...a) {
      if (armed) { dead.add(this); armed = false; }
      if (dead.has(this)) throw new DOMException('Connection to Indexed Database server lost', 'UnknownError');
      return real.apply(this, a);
    };
  });
  await add(pg, 'Tofu');
  await reopen(pg);
  await until('the item after reopening', async () => (await items(pg)).includes('Tofu'), { timeout: 5000 });
});

await browser.close(); server.closeAllConnections(); server.close();
if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('offline: all passed');
