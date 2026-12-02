/*
 * Getting back under the cap.
 *
 * A delete only sets a tombstone, so the item keeps its ~382 B until the TTL
 * expires. Before fitToCap existed, that made an over-cap list unrecoverable:
 * deleting every item on it still left the payload too big to publish, so the
 * list could not sync for thirty days — and the UI told the user to remove
 * items, which did nothing. These tests pin that down.
 *
 * Run: node tests/recovery.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'index.html'), 'utf8');
const logic = src.slice(src.indexOf('/* --- config'), src.indexOf('/* --- controller'));
const stub = 'const getPublicKey=()=>new Uint8Array(32),nip44v2={utils:{}},'
  + 'sha256=()=>new Uint8Array(32),nip19={},bytesToHex=()=>"",hexToBytes=()=>new Uint8Array(),'
  + 'utf8ToBytes=()=>new Uint8Array(),generateSecretKey=()=>new Uint8Array(32),finalizeEvent=()=>({});\n';
const app = new Function(`${stub}${logic}\nreturn { EMPTY_STATE, addItem, removeItem, setChecked,
  pruneTombstones, fitToCap, stateBytes, itemsOverCap, visibleItems, MAX_PLAINTEXT_BYTES,
  TOMBSTONE_TTL_MS, TOMBSTONE_CAP, rememberName };`)();
const { EMPTY_STATE, addItem, removeItem, pruneTombstones, fitToCap, stateBytes,
  itemsOverCap, visibleItems, MAX_PLAINTEXT_BYTES } = app;

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};
const C = 'ab12';
// Exactly what _flush encrypts.
const published = (s) => stateBytes(fitToCap(pruneTombstones(s)));

function overCapList(target = 43000) {
  let s = EMPTY_STATE, n = 0;
  while (published(s) < target) { s = addItem(s, C, { name: `Item number ${n}` }); n++; }
  return s;
}

console.log('\na delete still costs what it cost');

check('removing an item leaves a tombstone of the same size', () => {
  let s = addItem(EMPTY_STATE, C, { name: 'Oat milk' });
  const before = stateBytes(s);
  const after = stateBytes(removeItem(s, C, Object.keys(s.items)[0]));
  assert.ok(Math.abs(after - before) < 8,
    `a tombstone should cost about the same as the item (${before} -> ${after})`);
});

check('pruneTombstones alone keeps a fresh tombstone', () => {
  let s = addItem(EMPTY_STATE, C, { name: 'Oat milk' });
  s = removeItem(s, C, Object.keys(s.items)[0]);
  assert.equal(Object.keys(pruneTombstones(s).items).length, 1,
    'a tombstone under the TTL is kept, which is why fitToCap is needed');
});

console.log('\nan over-cap list can be recovered by removing items');

check('removing items actually shrinks the published payload', () => {
  const s = overCapList();
  const before = published(s);
  const id = Object.keys(s.items)[0];
  const after = published(removeItem(s, C, id));
  assert.ok(after < before - 100,
    `removing an item freed only ${before - after} B; tombstones are not being dropped`);
});

check('removing enough items gets back under the cap', () => {
  let s = overCapList();
  assert.ok(published(s) > MAX_PLAINTEXT_BYTES, 'fixture is not over the cap');
  let removed = 0;
  for (const id of Object.keys(s.items)) {
    s = removeItem(s, C, id); removed++;
    if (published(s) <= MAX_PLAINTEXT_BYTES) break;
  }
  assert.ok(published(s) <= MAX_PLAINTEXT_BYTES,
    'the list could not be brought under the cap by removing every item');
  assert.ok(visibleItems(s).length > 0,
    'recovery should not require emptying the whole list');
  console.log(`       (recovered after ${removed} removals, ${visibleItems(s).length} items left)`);
});

check('the advertised count is what it actually takes', () => {
  let s = overCapList();
  const predicted = itemsOverCap(fitToCap(pruneTombstones(s)));
  assert.ok(predicted > 0, 'no count offered for an over-cap list');
  let removed = 0;
  for (const id of Object.keys(s.items)) {
    s = removeItem(s, C, id); removed++;
    if (published(s) <= MAX_PLAINTEXT_BYTES) break;
  }
  assert.ok(Math.abs(predicted - removed) <= 2,
    `told the user ${predicted} items, actually took ${removed}`);
});

console.log('\nfitToCap is conservative');

check('it does nothing to a list that already fits', () => {
  const s = addItem(addItem(EMPTY_STATE, C, { name: 'Bread' }), C, { name: 'Milk' });
  assert.deepEqual(fitToCap(s), s, 'a healthy list must not be touched');
});

check('it never drops a live item', () => {
  const s = overCapList(44000);
  const liveBefore = visibleItems(s).map((i) => i.id).sort();
  const liveAfter = visibleItems(fitToCap(pruneTombstones(s))).map((i) => i.id).sort();
  assert.deepEqual(liveAfter, liveBefore, 'fitToCap removed an item the user can see');
});

check('it drops the oldest tombstones first', () => {
  let s = EMPTY_STATE;
  for (let i = 0; i < 40; i++) s = addItem(s, C, { name: `Item ${i}` });
  const ids = Object.keys(s.items);
  for (const id of ids.slice(0, 20)) s = removeItem(s, C, id);   // in order, so t ascends
  const kept = fitToCap(s, stateBytes(s) - 3000);
  const survivingTombs = Object.entries(kept.items).filter(([, i]) => i.deleted.v);
  const droppedIds = ids.slice(0, 20).filter((id) => !kept.items[id]);
  assert.ok(droppedIds.length > 0, 'nothing was dropped');
  const newestDropped = Math.max(...droppedIds.map((id) => s.items[id].deleted.t));
  for (const [, i] of survivingTombs) {
    assert.ok(i.deleted.t >= newestDropped, 'a newer tombstone was dropped before an older one');
  }
});

console.log('\nthe message is built without htm whitespace hazards');

check('each sentence is a single JS string, not multi-line markup', () => {
  // htm trims whitespace around a newline inside a text run, which once
  // rendered "of a\n  40 KB" as "of a40 KB".
  const note = src.slice(src.indexOf('const msg = over'), src.indexOf("return html`<div class=${'size-note'"));
  assert.ok(note.length > 50, 'could not isolate the size-note message');
  const templates = note.split('`').filter((_, i) => i % 2 === 1);
  assert.ok(templates.length >= 2, 'expected two message strings');
  for (const t of templates) {
    assert.ok(!t.includes('\n'),
      `a message string spans lines, so htm/JS whitespace can join words: ${t.slice(0, 60)}...`);
  }
});

check('the size note renders one plain string, no nested markup', () => {
  const div = src.match(/return html`<div class=\$\{'size-note'[^`]*`/);
  assert.ok(div, 'size-note div not found');
  assert.ok(!div[0].includes('\n'), 'the note element spans lines');
});

console.log('\nordinary use stays bounded');

check('tombstone count is capped, not just aged', () => {
  const { TOMBSTONE_CAP, rememberName } = app;
  assert.ok(TOMBSTONE_CAP > 0, 'no tombstone cap');
  let s = EMPTY_STATE;
  for (let i = 0; i < 200; i++) {
    const t = addItem(s, C, { name: `Shop item ${i}` });
    const id = Object.keys(t.items).find((k) => !s.items[k]);
    s = pruneTombstones(removeItem(t, C, id));
  }
  const tombs = Object.values(pruneTombstones(s).items).filter((i) => i.deleted.v).length;
  assert.equal(tombs, TOMBSTONE_CAP,
    `200 add/remove cycles left ${tombs} tombstones; age alone does not bound the payload`);
});

check('a short list stays far from the cap after a month of shopping', () => {
  let s = EMPTY_STATE;
  for (const n of ['Tomato sauce', 'Protein bars', 'Chopped tomatoes', 'Double cream',
    'Peas', 'Onions', 'Kitchen roll', 'Tomato puree', 'Wipes', 'Oat milk', 'Bread',
    'Bananas']) s = addItem(s, C, { name: n });
  const liveIds = new Set(Object.keys(s.items));
  for (let i = 0; i < 200; i++) {
    const t = addItem(s, C, { name: `Shop item ${i}` });
    const id = Object.keys(t.items).find((k) => !liveIds.has(k) && !s.items[k]);
    s = pruneTombstones(removeItem(t, C, id));
  }
  assert.equal(visibleItems(s).length, 12, 'the visible list changed');
  const used = published(s) / MAX_PLAINTEXT_BYTES;
  assert.ok(used < 0.8,
    `a 12-item list sat at ${Math.round(used * 100)}% of the cap after ordinary use`);
  console.log(`       (12 items, 200 shops -> ${Math.round(used * 100)}% of cap)`);
});

check('a realistic list length fits comfortably', () => {
  let s = EMPTY_STATE;
  for (let i = 0; i < 60; i++) s = addItem(s, C, { name: `Grocery item ${i}` });
  assert.ok(published(s) <= MAX_PLAINTEXT_BYTES,
    '60 live items should fit; the cap would be too tight to be usable');
});

check('fitToCap leaves headroom instead of pinning at the limit', () => {
  // Built without pruning, so the tombstones survive to give fitToCap
  // something to drop. In normal use TOMBSTONE_CAP gets there first; this is
  // the backstop, e.g. state arriving from an older build.
  let s = EMPTY_STATE;
  for (let i = 0; i < 130; i++) s = addItem(s, C, { name: `Item ${i}` });
  const ids = Object.keys(s.items);
  for (const id of ids.slice(0, 90)) s = removeItem(s, C, id);
  assert.ok(stateBytes(s) > MAX_PLAINTEXT_BYTES, 'fixture is not over the cap');
  const after = stateBytes(fitToCap(s));
  assert.ok(after <= MAX_PLAINTEXT_BYTES * 0.95,
    `fitted to ${Math.round(after / MAX_PLAINTEXT_BYTES * 100)}% of cap; `
    + 'stopping at the limit means the next item trips it again');
  assert.equal(visibleItems(fitToCap(s)).length, 40, 'a live item was dropped');
});

check('fitToCap cannot rescue a list whose live items alone exceed the cap', () => {
  // Honest limit: it only drops tombstones. The UI has to ask the user.
  let s = EMPTY_STATE;
  for (let i = 0; i < 120; i++) s = addItem(s, C, { name: `Item ${i}` });
  assert.ok(stateBytes(fitToCap(s)) > MAX_PLAINTEXT_BYTES);
  assert.ok(itemsOverCap(fitToCap(s)) > 0, 'the user is given no count to act on');
});

console.log(failures ? `\n${failures} failing\n` : '\nall passing\n');
process.exit(failures ? 1 : 0);
