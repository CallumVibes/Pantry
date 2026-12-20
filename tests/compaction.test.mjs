/*
 * Payload compaction: ticked-item purge, slim tombstones, register hydration.
 *
 * The list was filling up every few weeks even though tombstones were already
 * aged and capped. Three reasons, all checked here:
 *
 *   1. Ticked items are live items, so no cap touched them. They accumulated
 *      one shop at a time.
 *   2. `Clear` turns a ticked item into a tombstone, and a tombstone carried
 *      the item's whole body -- so clearing freed nothing at all.
 *   3. Four of an item's seven registers are empty on an ordinary item and
 *      still cost ~48 B each.
 *
 * The risk in fixing (1) and (2) is resurrection: dropping an item outright
 * loses the tombstone that stops an out-of-date peer adding it back. Those
 * merge properties are the bulk of this file.
 *
 * Run: node tests/compaction.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'index.html'), 'utf8');
const start = src.indexOf('/* --- config');
const end = src.indexOf('/* --- controller');
assert.ok(start > 0 && end > start, 'could not locate the pure-logic section');
const logic = src.slice(start, end);

const EXPORTS = ['EMPTY_STATE', 'MAX_PLAINTEXT_BYTES', 'CHECKED_TTL_MS',
  'TOMBSTONE_TTL_MS', 'TOMBSTONE_CAP', 'stateBytes', 'addItem', 'setChecked',
  'removeItem', 'mergeList', 'pruneTombstones', 'purgeOldChecked', 'fitToCap',
  'visibleItems', 'statesEqual', 'hydrateItem', 'compactItem', 'canonical',
  'pruneHistory', 'recentNames', 'forgetName', 'rememberName', 'HISTORY_CAP',
  'HIDDEN_CAP', 'HIDDEN_TTL_MS', 'histName', 'mergeHistory'];
const stub = 'const getPublicKey=()=>new Uint8Array(32), nip44v2={utils:{}}, '
  + 'sha256=()=>new Uint8Array(32), nip19={}, bytesToHex=()=>"", '
  + 'hexToBytes=()=>new Uint8Array(), utf8ToBytes=()=>new Uint8Array(), '
  + 'generateSecretKey=()=>new Uint8Array(32), finalizeEvent=()=>({});\n';
const app = new Function(`${stub}${logic}\nreturn { ${EXPORTS.join(', ')} };`)();
const { EMPTY_STATE, MAX_PLAINTEXT_BYTES, CHECKED_TTL_MS, TOMBSTONE_CAP,
  stateBytes, addItem, setChecked, removeItem, mergeList, pruneTombstones,
  purgeOldChecked, fitToCap, visibleItems, hydrateItem, canonical,
  pruneHistory, recentNames, forgetName, rememberName, HISTORY_CAP, HIDDEN_CAP,
  HIDDEN_TTL_MS, histName, mergeHistory } = app;

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};
const C = 'ab12';
const DAY = 24 * 60 * 60 * 1000;
const compact = (s) => fitToCap(pruneTombstones(purgeOldChecked(s)));

// Backdate every register on an item, so age-based rules can be exercised
// without waiting a fortnight.
function ageItem(s, id, ms) {
  const i = s.items[id]; const out = { id: i.id, born: i.born - ms };
  for (const k of ['name','qty','note','cat','checked','deleted','prio'])
    if (i[k]) out[k] = { ...i[k], t: Math.max(1, i[k].t - ms) };
  return { ...s, items: { ...s.items, [id]: out } };
}
const lastId = (s) => Object.keys(s.items)[Object.keys(s.items).length - 1];
function addNamed(s, name) { const next = addItem(s, C, { name }); return [next, lastId(next)]; }

console.log('\nticked items are purged once they are past the cutoff');

check('a ticked item older than the TTL is dropped outright, not tombstoned', () => {
  let [s, id] = addNamed(EMPTY_STATE, 'Tomato sauce');
  s = setChecked(s, C, id, true);
  s = ageItem(s, id, CHECKED_TTL_MS + DAY);
  const out = purgeOldChecked(s);
  assert.equal(out.items[id], undefined, 'the item should be gone entirely');
});

check('a ticked item inside the TTL is kept, so Got it still works', () => {
  let [s, id] = addNamed(EMPTY_STATE, 'Peas');
  s = setChecked(s, C, id, true);
  s = ageItem(s, id, 2 * DAY);
  assert.ok(purgeOldChecked(s).items[id], 'two days old should survive');
});

check('an unticked item is never purged, however old', () => {
  let [s, id] = addNamed(EMPTY_STATE, 'Celery');
  s = ageItem(s, id, 400 * DAY);
  assert.ok(purgeOldChecked(s).items[id], 'outstanding items have no expiry');
});

check('unticking resets the clock', () => {
  let [s, id] = addNamed(EMPTY_STATE, 'Mushroom');
  s = setChecked(s, C, id, true);
  s = ageItem(s, id, CHECKED_TTL_MS + DAY);
  s = setChecked(s, C, id, false);          // back on the list, fresh timestamp
  assert.ok(purgeOldChecked(s).items[id], 'an item put back must not vanish');
});

console.log('\ntombstones carry only what a tombstone is for');

check('a tombstone keeps its id and deletion time and drops the body', () => {
  let [s, id] = addNamed(EMPTY_STATE, 'Yukon gold potatoes');
  s = removeItem(s, C, id);
  const t = pruneTombstones(s).items[id];
  assert.ok(t.deleted.v === true && t.deleted.t > 0, 'deletion must survive');
  assert.equal(t.name, undefined, 'the name is dead weight on a tombstone');
});

check('a slimmed tombstone still blocks resurrection from a stale peer', () => {
  let [a, id] = addNamed(EMPTY_STATE, 'Baklava');
  const stale = a;                            // a peer that never saw the delete
  a = pruneTombstones(removeItem(a, C, id));  // delete, then slim
  const merged = mergeList(a, stale);
  assert.equal(visibleItems(merged).length, 0, 'the item must stay deleted');
  const other = mergeList(stale, a);
  assert.equal(visibleItems(other).length, 0, 'and in the other merge order');
});

check('hydrate gives a stripped item readable registers', () => {
  const h = hydrateItem({ id: 'x', born: 1, deleted: { v: true, t: 5, c: C } });
  assert.equal(h.name.v, '', 'name must read back as empty, not undefined');
  assert.equal(h.checked.v, false, 'checked must read back as false');
  assert.equal(h.name.t, 0, 'an absent register must always lose LWW');
});

check('an absent register never beats a real write', () => {
  // The tombstone's delete is the newest thing either side knows, so it must
  // hold -- while its absent name loses to the peer's real one.
  let [full] = addNamed(EMPTY_STATE, 'Piping bag');
  const id = Object.keys(full.items)[0];
  const named = { ...full.items[id], id: 'x' };
  const newest = Math.max(...['name','qty','note','cat','checked','deleted','prio']
    .map((k) => named[k].t)) + 1;
  const stripped = { id: 'x', born: 1, deleted: { v: true, t: newest, c: C } };
  const m = hydrateItem(mergeList({ ...EMPTY_STATE, items: { x: stripped } },
                                  { ...EMPTY_STATE, items: { x: named } }).items.x);
  assert.equal(m.deleted.v, true, 'the newer deletion must hold');
  const live = hydrateItem(mergeList(
    { ...EMPTY_STATE, items: { x: { id: 'x', born: 1 } } },   // nothing but an id
    { ...EMPTY_STATE, items: { x: named } }).items.x);
  assert.equal(live.name.v, 'Piping bag', 'an absent name must lose to a real one');
  assert.equal(live.deleted.v, false, 'and an absent delete must not delete it');
});

console.log('\nmerge stays commutative and idempotent across compaction');

check('compacted and uncompacted replicas converge, in both orders', () => {
  let s = EMPTY_STATE;
  for (const n of ['Onion', 'Celery', 'Mushroom', 'Baklava']) [s] = addNamed(s, n);
  const ids = Object.keys(s.items);
  s = setChecked(s, C, ids[0], true);
  s = ageItem(s, ids[0], CHECKED_TTL_MS + DAY);
  s = removeItem(s, C, ids[1]);
  const a = compact(s), b = s;
  const ab = mergeList(a, b), ba = mergeList(b, a);
  assert.equal(canonical(visibleItems(ab).map((i) => i.name.v)),
               canonical(visibleItems(ba).map((i) => i.name.v)), 'order must not matter');
});

check('merging a compacted state with itself changes nothing', () => {
  let s = EMPTY_STATE;
  for (const n of ['Onion', 'Peas', 'Oat milk']) [s] = addNamed(s, n);
  s = removeItem(s, C, Object.keys(s.items)[0]);
  const c1 = compact(s);
  assert.equal(canonical(mergeList(c1, c1)), canonical(c1), 'merge must be idempotent');
});

check('an old-format payload with every register still merges', () => {
  let [s, id] = addNamed(EMPTY_STATE, 'Peanut butter');
  const old = JSON.parse(JSON.stringify(s));     // full seven-register item
  const merged = mergeList(compact(s), old);
  assert.equal(visibleItems(merged)[0].name.v, 'Peanut butter');
});

console.log('\nthe payload of an active household stops growing');

// Eight weeks of shopping: a weekly shop of 18 items, ticked off and cleared,
// with five staples always outstanding. This is the shape that was filling up.
function household(weeks, { purge }) {
  let s = EMPTY_STATE;
  for (const n of ['Onion', 'Celery', 'Mushroom', 'Baklava', 'Piping bag']) [s] = addNamed(s, n);
  for (let w = weeks; w >= 1; w--) {
    const age = w * 7 * DAY;
    const bought = [];
    for (let k = 0; k < 18; k++) { const [n2, id] = addNamed(s, `Item ${w}-${k}`); s = n2; bought.push(id); }
    for (const id of bought) { s = setChecked(s, C, id, true); s = ageItem(s, id, age); }
    if (w % 2 === 0) for (const id of bought) s = removeItem(s, C, id);   // Clear, every other week
    s = purge ? compact(s) : fitToCap(pruneTombstones(s));
  }
  return s;
}

check('eight weeks of shopping fits well inside the cap', () => {
  const after = stateBytes(household(8, { purge: true }));
  console.log(`       ${(after / 1024).toFixed(1)} KB of ${(MAX_PLAINTEXT_BYTES / 1024).toFixed(0)} KB`);
  assert.ok(after < MAX_PLAINTEXT_BYTES * 0.5,
    `expected under half the cap, got ${after} B`);
});

check('the visible list is unchanged by compaction', () => {
  const names = visibleItems(household(8, { purge: true }))
    .filter((i) => !i.checked.v).map((i) => i.name.v).sort();
  assert.deepEqual(names, ['Baklava', 'Celery', 'Mushroom', 'Onion', 'Piping bag']);
});

check('clearing Got it now actually frees space', () => {
  let s = EMPTY_STATE; const ids = [];
  for (let k = 0; k < 20; k++) { const [n2, id] = addNamed(s, `Thing ${k}`); s = n2; ids.push(id); }
  for (const id of ids) s = setChecked(s, C, id, true);
  const before = stateBytes(compact(s));
  for (const id of ids) s = removeItem(s, C, id);
  const after = stateBytes(compact(s));
  console.log(`       ${(before / 1024).toFixed(1)} KB -> ${(after / 1024).toFixed(1)} KB`);
  assert.ok(after < before * 0.5, `clearing freed too little: ${before} -> ${after}`);
});

console.log('\nforgotten suggestions stop eating the suggestion budget');

// Forgetting stamps now(), so a hidden entry sorts above every real one. When
// both shared a single cap, forgetting things silently deleted the
// suggestions the cap existed to keep.
check('forgetting things does not evict live suggestions', () => {
  let s = EMPTY_STATE;
  for (let k = 0; k < HISTORY_CAP; k++) s = rememberName(s, `Thing ${k}`);
  for (let k = 0; k < 25; k++) s = forgetName(s, `Gone ${k}`);
  const kept = pruneHistory(s.history);
  const live = Object.values(kept).filter((e) => !e.hidden).length;
  assert.equal(live, HISTORY_CAP, `expected ${HISTORY_CAP} live, got ${live}`);
});

check('hidden entries are capped too, so they cannot grow without bound', () => {
  let s = EMPTY_STATE;
  for (let k = 0; k < 80; k++) s = forgetName(s, `Gone ${k}`);
  const hidden = Object.values(pruneHistory(s.history)).filter((e) => e.hidden).length;
  assert.equal(hidden, HIDDEN_CAP, `expected ${HIDDEN_CAP} hidden, got ${hidden}`);
});

check('a forget expires once no peer could still be holding the old copy', () => {
  const h = { 'oat milk': { t: Date.now() - HIDDEN_TTL_MS - DAY, hidden: true } };
  assert.deepEqual(pruneHistory(h), {}, 'an ancient forget is just dead weight');
});

check('a forget still beats a peer that never saw it', () => {
  let a = rememberName(EMPTY_STATE, 'Oat milk');
  const stale = a;
  a = forgetName(a, 'Oat milk');
  const m = mergeHistory(stale.history, a.history);
  assert.ok(m['oat milk'].hidden, 'the newer forget must win on merge');
  const m2 = mergeHistory(a.history, stale.history);
  assert.ok(m2['oat milk'].hidden, 'and in the other order');
});

check('a hidden entry carries no name, because nothing displays it', () => {
  const e = forgetName(EMPTY_STATE, 'Oat milk').history['oat milk'];
  assert.equal(e.name, undefined, 'a name on a hidden entry is dead weight');
});

check('a suggestion forgotten then re-added comes back', () => {
  let s = rememberName(EMPTY_STATE, 'Oat milk');
  s = forgetName(s, 'Oat milk');
  assert.ok(!recentNames(s).includes('Oat milk'), 'forgetting must hide it');
  s = rememberName(s, 'Oat milk');
  assert.ok(recentNames(s).includes('Oat milk'), 'adding it again must bring it back');
});

check('a display name is recovered from the key when it was not stored', () => {
  assert.equal(histName('oat milk', { t: 1 }), 'Oat milk');
  assert.equal(histName('hp sauce', { name: 'HP sauce', t: 1 }), 'HP sauce');
});

check('names survive a remember/prune round trip', () => {
  let s = EMPTY_STATE;
  for (const n of ['Oat milk', 'HP sauce', 'Yukon gold potatoes']) s = rememberName(s, n);
  const names = recentNames({ ...s, history: pruneHistory(s.history) }).sort();
  assert.deepEqual(names, ['HP sauce', 'Oat milk', 'Yukon gold potatoes']);
});

console.log(failures ? `\n${failures} failing\n` : '\nall passing\n');
process.exit(failures ? 1 : 0);
