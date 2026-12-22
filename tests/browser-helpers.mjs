/*
 * Shared plumbing for the browser-driven tests, so browser-sync.mjs and
 * browser-storage.mjs cannot drift apart.
 *
 * Not named *.test.mjs on purpose: tests/run.sh globs that pattern and is
 * deliberately dependency-free, while these need Playwright.
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };

/** Serve the app. With a relay URL, that list is the only thing changed. */
export function serve(relayUrl = null) {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url.split('?')[0]);
    const file = join(root, path === '/' ? 'index.html' : path);
    if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404); return res.end(); }
    let body = readFileSync(file);
    if (relayUrl && file.endsWith('index.html')) {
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

/* Wait for a condition, never for a duration. A fixed sleep passes on a quiet
 * machine and fails on a busy one, which is how the first browser test
 * behaved: green on a PR, red on main minutes later. */
export async function until(label, fn, { timeout = 20_000, every = 200 } = {}) {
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

/** Mounted means the boot screen is gone, not that N milliseconds passed. */
export const mounted = (pg) => pg.waitForFunction(
  () => window.__booted === true && !document.querySelector('.boot'), null, { timeout: 30_000 });

export async function newDevice(browser, origin, hash = '') {
  const ctx = await browser.newContext();          // its own storage, like a second phone
  const pg = await ctx.newPage();
  pg.errors = [];
  pg.ctx = ctx;
  pg.on('pageerror', (e) => pg.errors.push(String(e)));
  await pg.goto(origin + '/index.html' + hash, { waitUntil: 'load' });
  await mounted(pg);
  return pg;
}

export const items = (pg) => pg.$$eval('.row .name', (els) => els.map((e) => e.textContent.trim()));

export async function addItem(pg, name) {
  await pg.locator('input').first().fill(name);
  await pg.keyboard.press('Enter');
  await until(`"${name}" to appear on the device that added it`,
    async () => (await items(pg)).includes(name));
}

/** Start a brand new household on a fresh device. */
export async function startList(pg) {
  await pg.locator('text=Start the list').click();
  await until('the list screen', async () => (await pg.locator('.add input').count()) > 0);
}

export function reporter() {
  const state = { failures: 0 };
  return {
    state,
    check: async (name, fn) => {
      try { await fn(); console.log(`  ok   ${name}`); }
      catch (e) { state.failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
    },
    done: () => {
      console.log(state.failures ? `\n${state.failures} failing\n` : '\nall passing\n');
      process.exit(state.failures ? 1 : 0);
    },
  };
}

export async function loadPlaywright() {
  try { return (await import('playwright')).chromium; }
  catch {
    console.log('\n  skipped: Playwright is not installed.');
    console.log('  npm i -D playwright && npx playwright install --with-deps chromium\n');
    process.exit(0);
  }
}
