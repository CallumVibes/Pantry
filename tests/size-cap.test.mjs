/*
 * The event-size cap, derived rather than asserted.
 *
 * MAX_PLAINTEXT_BYTES exists because NIP-44 v2 pads the plaintext before
 * encrypting, so the event does not grow smoothly with the list: one byte of
 * extra JSON can add a whole padding chunk and push the base64 payload past
 * the 65536-byte limit most relays enforce. When that happens the relay drops
 * the event and the list stops syncing.
 *
 * The tempting way to clear a "too large" error is to nudge the cap up, so
 * this file never compares the constant against another literal. It computes
 * the true maximum from the spec's calc_padded_len algorithm and checks the
 * source against that — a raised cap fails here, because the relay limit does
 * not move with it.
 *
 * Run: node tests/size-cap.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'index.html'), 'utf8');

/* ---- the spec, transcribed from NIP-44 v2 -------------------------------- */

// calc_padded_len, straight from the spec. Plaintext is padded to a multiple
// of a chunk that is itself derived from the next power of two above the
// length, so the step size grows with the payload.
function calcPaddedLen(unpaddedLen) {
  assert.ok(unpaddedLen > 0, 'plaintext must be non-empty');
  if (unpaddedLen <= 32) return 32;
  const nextPower = 1 << (Math.floor(Math.log2(unpaddedLen - 1)) + 1);
  const chunk = nextPower <= 256 ? 32 : nextPower / 8;
  return chunk * (Math.floor((unpaddedLen - 1) / chunk) + 1);
}

// The encrypted payload is version(1) + nonce(32) + length prefix(2) +
// padded plaintext + MAC(32), base64-encoded with padding.
const PAYLOAD_OVERHEAD = 1 + 32 + 2 + 32;
const base64Len = (padded) => Math.ceil((PAYLOAD_OVERHEAD + padded) / 3) * 4;
const eventContentBytes = (plaintextBytes) => base64Len(calcPaddedLen(plaintextBytes));

/* ---- read what the app actually ships ------------------------------------ */

function readNumericConst(name) {
  const m = src.match(new RegExp(`const\\s+${name}\\s*=\\s*(\\d+)\\s*;`));
  assert.ok(m, `${name} not found in index.html`);
  return Number(m[1]);
}
const MAX_PLAINTEXT_BYTES = readNumericConst('MAX_PLAINTEXT_BYTES');
const RELAY_MAX_EVENT_BYTES = readNumericConst('RELAY_MAX_EVENT_BYTES');

/* ---- derive the true ceiling --------------------------------------------- */

// Walk up until the encoded content no longer fits. Computed, not quoted, so
// the expected value comes from the algorithm and not from this file.
function largestFittingPlaintext(limit) {
  let n = 1;
  while (eventContentBytes(n + 1) <= limit) n++;
  return n;
}
const ceiling = largestFittingPlaintext(RELAY_MAX_EVENT_BYTES);

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

console.log('\nNIP-44 padding behaviour');

check('padding steps in 8192-byte chunks in this range', () => {
  assert.equal(calcPaddedLen(40960), 40960);
  assert.equal(calcPaddedLen(40961), 49152);
  assert.equal(calcPaddedLen(40961) - calcPaddedLen(40960), 8192);
});

check('one byte over the ceiling overshoots the relay limit', () => {
  assert.ok(eventContentBytes(ceiling) <= RELAY_MAX_EVENT_BYTES);
  assert.ok(eventContentBytes(ceiling + 1) > RELAY_MAX_EVENT_BYTES);
});

check('the overshoot is a whole chunk, not a near miss', () => {
  // Worth stating: there is no headroom to reclaim by shaving a few bytes.
  const over = eventContentBytes(ceiling + 1) - RELAY_MAX_EVENT_BYTES;
  assert.ok(over > 64, `expected a decisive overshoot, got ${over} B`);
});

console.log('\nthe shipped cap');

check('MAX_PLAINTEXT_BYTES equals the computed ceiling', () => {
  assert.equal(MAX_PLAINTEXT_BYTES, ceiling,
    `cap is ${MAX_PLAINTEXT_BYTES} but the largest plaintext whose event fits `
    + `${RELAY_MAX_EVENT_BYTES} B is ${ceiling}. Raising the cap does not raise `
    + `the relay's limit — reduce the payload instead.`);
});

check('a list at the cap produces an event a relay will accept', () => {
  assert.ok(eventContentBytes(MAX_PLAINTEXT_BYTES) <= RELAY_MAX_EVENT_BYTES);
});

check('a list one byte over the cap would be rejected', () => {
  assert.ok(eventContentBytes(MAX_PLAINTEXT_BYTES + 1) > RELAY_MAX_EVENT_BYTES,
    'the cap is below the real ceiling — it should be raised to the computed value');
});

check('the cap leaves room for the rest of the event JSON', () => {
  // id, pubkey, sig, kind, created_at, tags sit alongside content.
  const envelope = RELAY_MAX_EVENT_BYTES - eventContentBytes(MAX_PLAINTEXT_BYTES);
  assert.ok(envelope > 512, `only ${envelope} B left for the event envelope`);
});

console.log(
  `\n  cap ${MAX_PLAINTEXT_BYTES} B plaintext`
  + ` -> ${calcPaddedLen(MAX_PLAINTEXT_BYTES)} B padded`
  + ` -> ${eventContentBytes(MAX_PLAINTEXT_BYTES)} B base64`
  + ` (limit ${RELAY_MAX_EVENT_BYTES})`);

/* ---- the publish path --------------------------------------------------- */
/*
 * These read the source rather than running ListSync, which needs relays and
 * IndexedDB to construct. They guard the shape of the oversized branch, which
 * is easy to "simplify" back into the bug: _flush clears `dirty` before it
 * encrypts, so a branch that returns without restoring it leaves the app
 * believing everything is saved while the relay has nothing.
 */
const flush = src.slice(src.indexOf('async _flush()'), src.indexOf('_persist() {'));
assert.ok(flush.length > 200, 'could not isolate _flush');
const branch = flush.slice(flush.indexOf("includes('too large')"));
assert.ok(branch.length > 50, 'could not isolate the oversized branch');
const branchBody = branch.slice(0, branch.indexOf('\n      }') + 8);

console.log('\nthe oversized publish path');

check('_flush still clears dirty before encrypting', () => {
  // If this changes, the guard below is no longer needed — check why.
  assert.match(flush.slice(0, 200), /this\.dirty = false/);
});

check('the oversized branch restores the dirty flag', () => {
  assert.match(branchBody, /this\.dirty = true/,
    'without this the app reports the list as saved when nothing was published');
});

check('the oversized branch persists the pruned state', () => {
  assert.match(branchBody, /this\._persist\(\)/,
    'the pruned state would be lost on reload');
});

check('the oversized branch starts no retry timer', () => {
  // Re-encrypting the same payload can only fail again; recovery comes from
  // the next edit or wake, not from a timer.
  assert.ok(!/setTimeout/.test(branchBody),
    'a retry timer here spins on a failure that cannot resolve itself');
});

check('the oversized branch reports it as a size problem, not as offline', () => {
  assert.match(branchBody, /oversized: true/,
    'the UI needs to distinguish this from being offline');
  assert.ok(!/online: false/.test(branchBody),
    'the relay is reachable; calling this offline misleads the user');
});

check('a successful publish clears the oversized flag', () => {
  const ok = flush.slice(0, flush.indexOf('} catch'));
  assert.match(ok, /oversized: false/, 'the notice would stick after a fix');
});

console.log(failures ? `\n${failures} failing\n` : '\nall passing\n');
process.exit(failures ? 1 : 0);
