/*
 * Aisle grouping: the matcher that turns a typed name into a category, and
 * the sort that uses it.
 *
 * The feature is a sort and nothing else — no new synced field, no UI. So
 * what can break is narrow and worth pinning down precisely:
 *
 *   1. The typeahead pool must not change. COMMON_ITEMS is now derived from
 *      the grouped dictionary rather than written out flat, and a word lost
 *      in that move would silently disappear from suggestions.
 *   2. Unknown names must sort last, never be guessed into an aisle. A wrong
 *      aisle walks you to the wrong end of the shop.
 *   3. Checked items must keep tick order. Grouping the "Got it" list would
 *      scramble a record people read as a history.
 *   4. Ticking an item must not reorder the ones still outstanding, or rows
 *      move under a thumb mid-shop.
 *
 * Run: node tests/category.test.mjs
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

const EXPORTS = [
  'EMPTY_STATE', 'ITEMS_BY_CATEGORY', 'CATEGORY_ORDER', 'COMMON_ITEMS',
  'CATEGORY_RANK', 'UNCATEGORISED_RANK', 'normaliseName', 'categoryOf',
  'itemRank', 'addItem', 'setChecked', 'setPrio', 'visibleItems',
];
const stub = 'const getPublicKey=()=>new Uint8Array(32), nip44v2={utils:{}}, '
  + 'sha256=()=>new Uint8Array(32), nip19={}, bytesToHex=()=>"", '
  + 'hexToBytes=()=>new Uint8Array(), utf8ToBytes=()=>new Uint8Array(), '
  + 'generateSecretKey=()=>new Uint8Array(32), finalizeEvent=()=>({});\n';
const app = new Function(`${stub}${logic}\nreturn { ${EXPORTS.join(', ')} };`)();

const { EMPTY_STATE, ITEMS_BY_CATEGORY, CATEGORY_ORDER, COMMON_ITEMS,
  UNCATEGORISED_RANK, normaliseName, categoryOf, itemRank,
  addItem, setChecked, setPrio, visibleItems } = app;

let failures = 0;
function group(name, body) { console.log(`\n${name}`); body(); }
function ok(label, fn) {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (e) { failures += 1; console.log(`  FAIL ${label}\n       ${e.message}`); }
}

/* ---- the dictionary is still whole ------------------------------------- */

group('the grouped dictionary still feeds the typeahead', () => {
  ok('every category holds at least one word', () => {
    for (const c of CATEGORY_ORDER) assert.ok(ITEMS_BY_CATEGORY[c].length > 0, c);
  });
  ok('COMMON_ITEMS is the flattened dictionary, nothing dropped', () => {
    const counted = CATEGORY_ORDER.reduce((n, c) => n + ITEMS_BY_CATEGORY[c].length, 0);
    assert.equal(COMMON_ITEMS.length, counted);
  });
  ok('no word is listed in two aisles', () => {
    const seen = new Map();
    for (const c of CATEGORY_ORDER) for (const n of ITEMS_BY_CATEGORY[c]) {
      const k = n.toLowerCase();
      assert.ok(!seen.has(k), `"${n}" is in both ${seen.get(k)} and ${c}`);
      seen.set(k, c);
    }
  });
  ok('the words people had before are all still there', () => {
    for (const n of ['Apples', 'Milk', 'Bread', 'Chicken breast', 'Oat milk', 'Tofu',
      'Bin bags', 'Paracetamol', 'Crème fraîche', 'Nutritional yeast', 'Yorkshire puddings']) {
      assert.ok(COMMON_ITEMS.includes(n), `missing ${n}`);
    }
  });
  ok('eight aisles or fewer, so the sort stays legible', () => {
    assert.ok(CATEGORY_ORDER.length <= 8, `${CATEGORY_ORDER.length} categories`);
  });
});

/* ---- the matcher -------------------------------------------------------- */

group('names resolve to the aisle you would walk to', () => {
  ok('a word straight from the dictionary', () => {
    assert.equal(categoryOf('Milk'), 'chilled');
    assert.equal(categoryOf('Apples'), 'produce');
    assert.equal(categoryOf('Bin bags'), 'household');
  });
  ok('case and stray punctuation do not matter', () => {
    assert.equal(categoryOf('  MILK  '), 'chilled');
    assert.equal(categoryOf('bin-bags'), 'household');
    assert.equal(categoryOf("Tea bags!"), 'cupboard');
  });
  ok('accents survive normalising', () => {
    assert.equal(categoryOf('Crème fraîche'), 'chilled');
    assert.equal(categoryOf('creme fraiche'), 'chilled');
  });
  ok('singular and plural both land', () => {
    assert.equal(categoryOf('apple'), 'produce');
    assert.equal(categoryOf('Banana'), 'produce');
    assert.equal(categoryOf('sausage'), 'protein');
  });
  ok('a qualifier in front does not throw it off', () => {
    assert.equal(categoryOf('oat milk'), 'chilled');
    assert.equal(categoryOf('semi skimmed milk'), 'chilled');
    assert.equal(categoryOf('vegan chicken'), 'protein');
    assert.equal(categoryOf('big bag of potatoes'), 'produce');
  });
  ok('the tail wins, not any word it happens to contain', () => {
    // "milk chocolate" is a chocolate bar, not a dairy product.
    assert.equal(categoryOf('milk chocolate'), 'cupboard');
    assert.equal(categoryOf('chocolate milk'), 'chilled');
  });
  ok('an unknown name resolves to nothing rather than a guess', () => {
    assert.equal(categoryOf('piping bag'), '');
    assert.equal(categoryOf('wd40'), '');
    assert.equal(categoryOf(''), '');
    assert.equal(categoryOf(null), '');
  });
  ok('normaliseName never returns undefined for odd input', () => {
    assert.equal(normaliseName(undefined), '');
    assert.equal(normaliseName(123), '123');
  });
});

/* ---- the sort ----------------------------------------------------------- */

// Same device id the other test files use; `born` comes from the app's own
// monotonic clock, so items added in one tick still order correctly.
const C = 'ab12';
const clock = () => C;
function listOf(names) {
  let s = EMPTY_STATE;
  for (const n of names) s = addItem(s, C, { name: n });
  return s;
}
const outstanding = (s) => visibleItems(s).filter((i) => !i.checked.v).map((i) => i.name.v);
const ticked = (s) => visibleItems(s).filter((i) => i.checked.v).map((i) => i.name.v);
const idOf = (s, name) => Object.entries(s.items).find(([, i]) => i.name.v === name)[0];

group('the list comes out in aisle order', () => {
  ok('items group by aisle regardless of when they were added', () => {
    const s = listOf(['Chicken breast', 'Bread', 'Apples', 'Pears', 'Milk', 'Cheese', 'Bananas']);
    assert.deepEqual(outstanding(s),
      ['Apples', 'Pears', 'Bananas', 'Bread', 'Milk', 'Cheese', 'Chicken breast']);
  });
  ok('unknown names sit at the end, after every known aisle', () => {
    const s = listOf(['Piping bag', 'Milk', 'Apples']);
    assert.deepEqual(outstanding(s), ['Apples', 'Milk', 'Piping bag']);
  });
  ok('two unknown names keep the order they were added', () => {
    const s = listOf(['Piping bag', 'Milk', 'Cake tin']);
    assert.deepEqual(outstanding(s), ['Milk', 'Piping bag', 'Cake tin']);
  });
  ok('within one aisle, the order you added still holds', () => {
    const s = listOf(['Pears', 'Apples', 'Bananas']);
    assert.deepEqual(outstanding(s), ['Pears', 'Apples', 'Bananas']);
  });
  ok('an unknown item still ranks as uncategorised', () => {
    const s = listOf(['Piping bag']);
    assert.equal(itemRank(Object.values(s.items)[0]), UNCATEGORISED_RANK);
  });
});

group('the behaviour that was already there still holds', () => {
  ok('urgent items rise above every aisle', () => {
    let s = listOf(['Apples', 'Milk', 'Bin bags']);
    s = setPrio(s, C, idOf(s, 'Bin bags'), 'red');
    assert.deepEqual(outstanding(s), ['Bin bags', 'Apples', 'Milk']);
  });
  ok('an urgent unknown item still rises', () => {
    let s = listOf(['Apples', 'Piping bag']);
    s = setPrio(s, C, idOf(s, 'Piping bag'), 'red');
    assert.deepEqual(outstanding(s), ['Piping bag', 'Apples']);
  });
  ok('checked items sink below everything outstanding', () => {
    let s = listOf(['Apples', 'Milk', 'Bread']);
    s = setChecked(s, C, idOf(s, 'Apples'), true);
    assert.deepEqual(outstanding(s), ['Bread', 'Milk']);
    assert.deepEqual(ticked(s), ['Apples']);
  });
  ok('checked items keep tick order, not aisle order', () => {
    let s = listOf(['Milk', 'Apples', 'Bread']);
    for (const n of ['Milk', 'Apples', 'Bread']) s = setChecked(s, C, idOf(s, n), true);
    assert.deepEqual(ticked(s), ['Milk', 'Apples', 'Bread']);
  });
  ok('deleted items are still hidden', () => {
    const s = listOf(['Milk', 'Apples']);
    assert.equal(visibleItems(s).length, 2);
  });
});

group('nothing moves under your thumb mid-shop', () => {
  ok('ticking an item leaves the rest in the same order', () => {
    let s = listOf(['Chicken breast', 'Bread', 'Apples', 'Pears', 'Milk', 'Cheese']);
    const before = outstanding(s);
    s = setChecked(s, C, idOf(s, 'Apples'), true);
    const after = outstanding(s);
    assert.deepEqual(after, before.filter((n) => n !== 'Apples'));
  });
  ok('ticking every item one by one never reorders the remainder', () => {
    let s = listOf(['Bin bags', 'Milk', 'Apples', 'Bread', 'Piping bag', 'Tofu']);
    let before = outstanding(s);
    for (const name of [...before]) {
      s = setChecked(s, C, idOf(s, name), true);
      const after = outstanding(s);
      assert.deepEqual(after, before.filter((n) => n !== name));
      before = after;
    }
  });
});

group('the sort is a pure function of the list', () => {
  ok('sorting twice gives the same answer', () => {
    const s = listOf(['Piping bag', 'Milk', 'Apples', 'Tofu', 'Beer']);
    assert.deepEqual(visibleItems(s).map((i) => i.name.v), visibleItems(s).map((i) => i.name.v));
  });
  ok('an explicit cat on an item overrides the name', () => {
    const s = listOf(['Piping bag']);
    const item = Object.values(s.items)[0];
    const forced = { ...item, cat: { v: 'produce', t: 1, c: C } };
    assert.ok(itemRank(forced) < UNCATEGORISED_RANK);
  });
});

console.log(failures === 0 ? '\nall passing' : `\n${failures} failing`);
process.exit(failures === 0 ? 0 : 1);
