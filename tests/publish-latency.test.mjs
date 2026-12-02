/*
 * How long "saving…" lasts.
 *
 * One relay holding the event means the change is saved; the other three are
 * redundancy, not a condition. Waiting for all of them hands the timing to the
 * slowest, and a relay that is down does not fail fast — it fails after its
 * own socket timeout. That is where seven or eight seconds came from on a list
 * that takes about a millisecond of local work.
 *
 * Run: node tests/publish-latency.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'index.html'), 'utf8');
/* Comments stripped before matching: the note in _flush names allSettled to
 * explain why it is gone, and a rule that reads prose fires on its own
 * documentation. (Same trap check-app.js calls out in the Recipes repo.) */
const stripComments = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const flush = stripComments(src.slice(src.indexOf('async _flush()'), src.indexOf('_persist() {')));

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

console.log('\nthe publish waits for one relay, not all four');

check('_flush does not wait on every relay', () => {
  assert.ok(!/allSettled/.test(flush),
    'allSettled gives the slowest relay control of when the app says "up to date"');
});

check('it resolves on the first acknowledgement', () => {
  assert.match(flush, /Promise\.any\(/, 'nothing resolves the publish early');
});

check('late rejections are absorbed', () => {
  assert.match(flush, /pubs\.forEach\(\(p\) => p\.catch\(\(\) => \{\}\)\)/,
    'a relay rejecting after the first ack would raise an unhandled rejection');
});

check('a total hang cannot wedge the publisher', () => {
  // `publishing` stays true until _flush returns, so an unbounded wait blocks
  // every later flush for the life of the page.
  assert.match(flush, /PUBLISH_ACK_MS/, 'no bound on the wait for an ack');
  const ms = Number((src.match(/const PUBLISH_ACK_MS = (\d+);/) || [])[1]);
  assert.ok(ms > 0 && ms <= 15000, `ack timeout is ${ms} ms`);
});

check('publishing is released on every path', () => {
  assert.match(flush, /finally \{ this\.publishing = false; \}/);
});

/* ---- the strategies, run against relays that behave badly --------------- */

const relay = (name, ms, ok = true) => () =>
  new Promise((res, rej) => setTimeout(() => (ok ? res(name) : rej(new Error(name))), ms));

const ACK_MS = Number((src.match(/const PUBLISH_ACK_MS = (\d+);/) || [])[1]);

async function waitAll(fs) {
  const results = await Promise.allSettled(fs.map((f) => f()));
  if (!results.some((r) => r.status === 'fulfilled')) throw new Error('all relays rejected');
}
async function waitFirst(fs) {
  const pubs = fs.map((f) => f());
  pubs.forEach((p) => p.catch(() => {}));
  let t;
  try {
    await Promise.race([
      Promise.any(pubs).catch(() => { throw new Error('all relays rejected'); }),
      new Promise((_, rej) => { t = setTimeout(() => rej(new Error('no relay confirmed in time')), ACK_MS); }),
    ]);
  } finally { clearTimeout(t); }
}
const timed = async (fn, fs) => {
  const t0 = Date.now();
  let err = null;
  try { await fn(fs); } catch (e) { err = e.message; }
  return { ms: Date.now() - t0, err };
};

// Short, scaled versions of the real thing, so the suite stays fast.
const HEALTHY = [relay('a', 20), relay('b', 30), relay('c', 40), relay('d', 50)];
const ONE_HUNG = [relay('a', 20), relay('b', 30), relay('c', 40), relay('d', 900)];
const ALL_BAD = [relay('a', 10, false), relay('b', 20, false), relay('c', 30, false), relay('d', 40, false)];

console.log('\nagainst relays that misbehave');

const results = [];
for (const [name, fs] of [['all healthy', HEALTHY], ['one hung', ONE_HUNG], ['all rejecting', ALL_BAD]]) {
  results.push([name, await timed(waitAll, fs), await timed(waitFirst, fs)]);
}

for (const [name, before, after] of results) {
  check(`${name}: the outcome is unchanged`, () => {
    assert.equal(Boolean(before.err), Boolean(after.err),
      `was ${before.err || 'ok'}, now ${after.err || 'ok'}`);
    if (before.err) assert.equal(before.err, after.err);
  });
}

check('a hung relay no longer decides the latency', () => {
  const [, before, after] = results.find(([n]) => n === 'one hung');
  assert.ok(before.ms > 800, `the old path returned in ${before.ms} ms; fixture is not slow enough`);
  assert.ok(after.ms < 200,
    `still ${after.ms} ms with one relay hung — the publish is waiting on more than the first ack`);
  console.log(`       (${before.ms} ms -> ${after.ms} ms)`);
});

check('a healthy publish is no slower than the fastest relay', () => {
  const [, , after] = results.find(([n]) => n === 'all healthy');
  assert.ok(after.ms < 100, `${after.ms} ms against relays that all answer within 50 ms`);
});

check('total failure is still reported, and still fast', () => {
  const [, , after] = results.find(([n]) => n === 'all rejecting');
  assert.equal(after.err, 'all relays rejected');
  assert.ok(after.ms < ACK_MS, 'a total rejection should not wait out the ack timeout');
});

console.log('\nopening the app is bounded too');

const refresh = stripComments(src.slice(src.indexOf('async refresh()'), src.indexOf('_onRemote(ev) {')));

check('the refresh query is bounded', () => {
  // nostr-tools resolves querySync through onclose, which needs every relay
  // to reach EOSE or close, so an unbounded query waits on the deadest one.
  assert.match(refresh, /maxWait: REFRESH_MAX_WAIT_MS/, 'querySync has no maxWait');
  const ms = Number((src.match(/const REFRESH_MAX_WAIT_MS = (\d+);/) || [])[1]);
  assert.ok(ms > 0 && ms <= 10000, `refresh bound is ${ms} ms`);
});

check('the live subscription is bounded as well', () => {
  const sub = stripComments(src.slice(src.indexOf('_subscribe() {'), src.indexOf('_onRemote(ev) {')));
  assert.match(sub, /maxWait: REFRESH_MAX_WAIT_MS/, 'subscribeMany has no maxWait');
});

check('any relay event marks the app online', () => {
  // oneose fires only once every relay has EOSEd, and _onRemote returns early
  // for an event already seen — which is the usual case on reopening — so
  // neither would set it.
  const sub = stripComments(src.slice(src.indexOf('_subscribe() {'), src.indexOf('_onRemote(ev) {')));
  assert.match(sub, /onevent: \(ev\) => \{ this\.opts\.onStatus\?\.\(\{ online: true \}\); this\._onRemote\(ev\); \}/,
    'the status is not set when the first event arrives');
});

check('a read does not report itself as saving', () => {
  assert.ok(!/onStatus\?\.\(\{ pending: true \}\)/.test(refresh),
    'refresh claims pending, which the status line renders as "saving…" on a clean list');
  assert.match(refresh, /pending: this\.dirty/);
});

/* The same two strategies, now for the open. */
console.log('\nagainst relays that misbehave, on open');

const MAXWAIT = Number((src.match(/const REFRESH_MAX_WAIT_MS = (\d+);/) || [])[1]);
const openTime = (latencies, bounded, earlyOnline) => new Promise((res) => {
  const t0 = Date.now(); let done = false, eosed = 0;
  const finish = () => { if (!done) { done = true; res(Date.now() - t0); } };
  for (const ms of latencies) {
    const capped = bounded ? Math.min(ms, MAXWAIT / 60) : ms;   // scaled, to keep the suite quick
    setTimeout(() => { if (earlyOnline) finish(); }, capped);
    setTimeout(() => { if (++eosed === latencies.length) finish(); }, capped);
  }
});
const HUNG = [20, 30, 40, 900];
const beforeOpen = await openTime(HUNG, false, false);
const afterOpen = await openTime(HUNG, true, true);

check('a hung relay no longer holds the open', () => {
  assert.ok(beforeOpen > 800, `the old path opened in ${beforeOpen} ms; fixture is not slow enough`);
  assert.ok(afterOpen < 100, `still ${afterOpen} ms with one relay hung`);
  console.log(`       (${beforeOpen} ms -> ${afterOpen} ms)`);
});

console.log('\nthe per-edit work is computed once');

check('onState does not prune and fit twice', () => {
  const h = src.slice(src.indexOf('onState: (st) =>'), src.indexOf('onStatus: (patch)'));
  const fits = (h.match(/fitToCap\(/g) || []).length;
  assert.equal(fits, 1, `onState calls fitToCap ${fits} times; it runs on every edit and every remote event`);
});

console.log(failures ? `\n${failures} failing\n` : '\nall passing\n');
process.exit(failures ? 1 : 0);
