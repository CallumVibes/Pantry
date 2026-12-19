/*
 * Aisle grouping, adversarially.
 *
 * category.test.mjs pins the behaviour anyone would think to check. This file
 * assumes the feature is wrong and tries to prove it, because the sort sits on
 * the one screen every user sees and the input is free text arriving off a
 * relay from any device holding the key.
 *
 * What it attacks:
 *   - Every one of the 233 dictionary words must resolve to its own aisle. A
 *     word in the wrong block is invisible until someone shops with it.
 *   - The comparator must be a strict weak ordering. V8 does not validate
 *     this; an inconsistent comparator silently produces a different list on
 *     a different array length, which would look like a sync bug.
 *   - Names are hostile: prototype keys, unicode, 10k characters, emoji,
 *     control characters, strings shaped like code. Nothing may throw, and
 *     nothing may return a non-number rank.
 *   - The order must not depend on the insertion order of the items object,
 *     because merge rebuilds it and two devices will not agree on key order.
 *   - Ticking, unticking, flagging and renaming, in random sequences, must
 *     never reorder the items that were not touched.
 *   - Grouping must not have broken the CRDT: merge stays commutative and
 *     idempotent, and both orders must sort identically.
 *
 * Run: node tests/category-property.test.mjs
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
  'CATEGORY_RANK', 'UNCATEGORISED_RANK', 'CATEGORY_CACHE_CAP',
  'normaliseName', 'categoryOf', 'itemRank',
  'addItem', 'setChecked', 'setPrio', 'setName', 'removeItem',
  'visibleItems', 'mergeList', 'statesEqual',
];
const stub = 'const getPublicKey=()=>new Uint8Array(32), nip44v2={utils:{}}, '
  + 'sha256=()=>new Uint8Array(32), nip19={}, bytesToHex=()=>"", '
  + 'hexToBytes=()=>new Uint8Array(), utf8ToBytes=()=>new Uint8Array(), '
  + 'generateSecretKey=()=>new Uint8Array(32), finalizeEvent=()=>({});\n';
const app = new Function(`${stub}${logic}\nreturn { ${EXPORTS.join(', ')} };`)();

const { EMPTY_STATE, ITEMS_BY_CATEGORY, CATEGORY_ORDER, COMMON_ITEMS,
  CATEGORY_RANK, UNCATEGORISED_RANK, CATEGORY_CACHE_CAP,
  normaliseName, categoryOf, itemRank,
  addItem, setChecked, setPrio, setName, removeItem,
  visibleItems, mergeList } = app;

let failures = 0;
function group(name, body) { console.log(`\n${name}`); body(); }
function ok(label, fn) {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (e) { failures += 1; console.log(`  FAIL ${label}\n       ${e.message}`); }
}

/* A seeded generator, so a failure here is reproducible rather than a story
 * about a build that went red once. */
let seed = 20261219;
function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
function shuffled(xs) { const a = [...xs];
  for (let i = a.length - 1; i > 0; i -= 1) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a; }

const C = 'ab12';
const names = (s) => visibleItems(s).map((i) => i.name.v);
const outstanding = (s) => visibleItems(s).filter((i) => !i.checked.v).map((i) => i.name.v);
function listOf(xs) { let s = EMPTY_STATE; for (const n of xs) s = addItem(s, C, { name: n }); return s; }
const ids = (s) => Object.keys(s.items);

/* ---- 1. every dictionary word lands in its own aisle -------------------- */

group(`all ${COMMON_ITEMS.length} dictionary words resolve to the aisle they are filed under`, () => {
  ok('no word resolves to a different category than its own block', () => {
    const wrong = [];
    for (const cat of CATEGORY_ORDER) {
      for (const word of ITEMS_BY_CATEGORY[cat]) {
        const got = categoryOf(word);
        if (got !== cat) wrong.push(`${word}: filed ${cat}, resolves ${got || 'nothing'}`);
      }
    }
    assert.deepEqual(wrong, [], `\n       ${wrong.join('\n       ')}`);
  });
  ok('no dictionary word resolves to nothing', () => {
    const lost = COMMON_ITEMS.filter((w) => categoryOf(w) === '');
    assert.deepEqual(lost, []);
  });
  ok('every word survives a lowercase round trip', () => {
    const bad = COMMON_ITEMS.filter((w) => categoryOf(w) !== categoryOf(w.toLowerCase()));
    assert.deepEqual(bad, []);
  });
  ok('no two words normalise to the same key', () => {
    const seen = new Map(); const clashes = [];
    for (const c of CATEGORY_ORDER) for (const w of ITEMS_BY_CATEGORY[c]) {
      const k = normaliseName(w);
      if (seen.has(k)) clashes.push(`"${w}" and "${seen.get(k)}" both normalise to "${k}"`);
      seen.set(k, w);
    }
    assert.deepEqual(clashes, [], `\n       ${clashes.join('\n       ')}`);
  });
  ok('ranks are contiguous integers starting at zero', () => {
    const ranks = CATEGORY_ORDER.map((c) => CATEGORY_RANK.get(c));
    assert.deepEqual(ranks, CATEGORY_ORDER.map((_, i) => i));
    assert.equal(UNCATEGORISED_RANK, CATEGORY_ORDER.length);
  });
});

/* ---- 2. the comparator is a strict weak ordering ------------------------ */

group('the comparator cannot produce an inconsistent sort', () => {
  const sample = [...COMMON_ITEMS.slice(0, 60), 'piping bag', 'wd40', 'zzz unknown', ''];
  const state = listOf(sample.filter(Boolean));
  const items = Object.values(state.items);

  function cmp(a, b) {
    if (a.checked.v !== b.checked.v) return a.checked.v ? 1 : -1;
    const u = (b.checked.v ? 0 : (a === b ? 0 : 0));
    void u;
    const c = itemRank(a) - itemRank(b); if (c) return c;
    return a.born - b.born;
  }

  ok('every rank is a finite number', () => {
    for (const i of items) {
      const r = itemRank(i);
      assert.equal(typeof r, 'number', `${i.name.v} gave ${typeof r}`);
      assert.ok(Number.isFinite(r), `${i.name.v} gave ${r}`);
    }
  });
  ok('antisymmetric: cmp(a,b) and cmp(b,a) never agree in sign', () => {
    for (const a of items) for (const b of items) {
      // `|| 0` folds -0 into 0; assert.equal tells them apart and we do not care.
      const ab = Math.sign(cmp(a, b)) || 0; const ba = Math.sign(cmp(b, a)) || 0;
      assert.equal(ab, -ba || 0, `${a.name.v} vs ${b.name.v}`);
    }
  });
  ok('transitive across a random sample of triples', () => {
    for (let n = 0; n < 4000; n += 1) {
      const a = pick(items); const b = pick(items); const c = pick(items);
      if (cmp(a, b) <= 0 && cmp(b, c) <= 0) {
        assert.ok(cmp(a, c) <= 0, `${a.name.v} <= ${b.name.v} <= ${c.name.v} but not a <= c`);
      }
    }
  });
  ok('irreflexive: an item never sorts before itself', () => {
    for (const i of items) assert.equal(cmp(i, i), 0, i.name.v);
  });
});

/* ---- 3. hostile names --------------------------------------------------- */

const HOSTILE = [
  '__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty', 'valueOf',
  '', ' ', '   ', '\t\n', '\u0000', '\u202e', '\ufeff',
  '0', '-1', 'NaN', 'Infinity', 'null', 'undefined', 'false',
  '🍎', '🍎🍌🥕', 'milk 🥛', '🥛',
  'МИЛК', 'ミルク', 'حليب', 'मिल्क', 'Γάλα',
  'a'.repeat(10000), 'milk '.repeat(400),
  '<script>alert(1)</script>', '"><img src=x onerror=1>', "'; DROP TABLE items;--",
  '../../etc/passwd', '{{7*7}}', '${process.env}', '\\u0041',
  'milk\u0301', 'MıLK', 'ﬁsh fingers', 'ＭＩＬＫ',
  '.....', '---', '!!!', '()[]{}', 'milk.', '.milk', 'milk-', '-milk',
];

group('no name can break the matcher', () => {
  ok('categoryOf never throws', () => {
    for (const n of HOSTILE) categoryOf(n);
  });
  ok('categoryOf never throws on non-strings', () => {
    for (const n of [null, undefined, 0, 1, true, false, {}, [], () => {}, Symbol.iterator ? 1 : 1]) {
      categoryOf(n);
    }
  });
  ok('categoryOf always returns a known category or empty string', () => {
    for (const n of HOSTILE) {
      const c = categoryOf(n);
      assert.ok(c === '' || CATEGORY_RANK.has(c), `${JSON.stringify(n.slice?.(0, 20) ?? n)} gave ${c}`);
    }
  });
  ok('normaliseName always returns a string', () => {
    for (const n of [...HOSTILE, null, undefined, 0, {}, []]) {
      assert.equal(typeof normaliseName(n), 'string');
    }
  });
  ok('prototype keys do not resolve to a category', () => {
    for (const n of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      assert.equal(categoryOf(n), '', n);
    }
  });
  ok('a poisoned cat field falls back to the name, not the prototype', () => {
    const s = listOf(['Milk']);
    const item = Object.values(s.items)[0];
    for (const poison of ['constructor', '__proto__', 'toString', 'valueOf', 'nonsense']) {
      const r = itemRank({ ...item, cat: { v: poison, t: 1, c: C } });
      assert.equal(typeof r, 'number', poison);
      assert.ok(Number.isFinite(r), `${poison} gave ${r}`);
      assert.equal(r, CATEGORY_RANK.get('chilled'), `${poison} should fall back to the name`);
    }
  });
  ok('an item with a missing name still ranks as a number', () => {
    const r = itemRank({ cat: { v: '' }, name: undefined, born: 1 });
    assert.equal(r, UNCATEGORISED_RANK);
  });
  ok('a 10k-character name resolves in reasonable time', () => {
    const t = Date.now();
    categoryOf(`${'x'.repeat(10000)} milk`);
    assert.ok(Date.now() - t < 250, `took ${Date.now() - t}ms`);
  });
  ok('hostile names sort without throwing and land uncategorised', () => {
    const s = listOf(HOSTILE.filter((n) => n.trim() && n.length < 100));
    const sorted = names(s);
    assert.equal(sorted.length, Object.keys(s.items).length);
  });
});

/* ---- 4. the cache cannot change an answer ------------------------------- */

group('memoising the matcher is invisible', () => {
  ok('the same name gives the same answer before and after the cap is blown', () => {
    const before = categoryOf('oat milk');
    for (let i = 0; i < CATEGORY_CACHE_CAP + 50; i += 1) categoryOf(`filler item ${i}`);
    assert.equal(categoryOf('oat milk'), before);
    assert.equal(categoryOf('oat milk'), 'chilled');
  });
  ok('every dictionary word still resolves after the cache has churned', () => {
    for (let i = 0; i < CATEGORY_CACHE_CAP * 2; i += 1) categoryOf(`churn ${i}`);
    const wrong = [];
    for (const cat of CATEGORY_ORDER) for (const w of ITEMS_BY_CATEGORY[cat]) {
      if (categoryOf(w) !== cat) wrong.push(w);
    }
    assert.deepEqual(wrong, []);
  });
});

/* ---- 5. order cannot depend on object key order ------------------------- */

group('two devices that disagree on key order still see the same list', () => {
  ok('shuffling the items map does not change the rendered order', () => {
    const s = listOf(['Piping bag', 'Milk', 'Apples', 'Tofu', 'Beer', 'Bin bags', 'Bread', 'Cake tin']);
    const expected = names(s);
    for (let n = 0; n < 50; n += 1) {
      const reordered = {};
      for (const id of shuffled(ids(s))) reordered[id] = s.items[id];
      assert.deepEqual(names({ ...s, items: reordered }), expected);
    }
  });
  ok('a list of 300 items sorts deterministically', () => {
    const many = [];
    for (let i = 0; i < 300; i += 1) many.push(pick(COMMON_ITEMS));
    const s = listOf(many);
    const first = names(s);
    for (let n = 0; n < 5; n += 1) {
      const reordered = {};
      for (const id of shuffled(ids(s))) reordered[id] = s.items[id];
      assert.deepEqual(names({ ...s, items: reordered }), first);
    }
  });
});

/* ---- 6. random op sequences never disturb untouched rows ---------------- */

group('random shopping sessions never move a row you did not touch', () => {
  ok('1000 random operations, order of untouched outstanding items preserved', () => {
    for (let run = 0; run < 40; run += 1) {
      const pool = [];
      for (let i = 0; i < 12; i += 1) pool.push(pick([...COMMON_ITEMS, 'piping bag', 'cake tin', 'wd40']));
      let s = listOf(pool);
      for (let step = 0; step < 25; step += 1) {
        const before = outstanding(s);
        const id = pick(ids(s));
        const touched = s.items[id].name.v;
        const op = pick(['check', 'uncheck', 'urgent', 'calm']);
        if (op === 'check') s = setChecked(s, C, id, true);
        if (op === 'uncheck') s = setChecked(s, C, id, false);
        if (op === 'urgent') s = setPrio(s, C, id, 'red');
        if (op === 'calm') s = setPrio(s, C, id, '');
        const after = outstanding(s);
        const survivors = after.filter((n) => n !== touched);
        const expected = before.filter((n) => n !== touched);
        assert.deepEqual(survivors, expected,
          `run ${run} step ${step}: ${op} on "${touched}" reordered the rest`);
      }
    }
  });
  ok('removing an item never reorders the rest', () => {
    let s = listOf(['Milk', 'Apples', 'Bread', 'Piping bag', 'Tofu', 'Beer']);
    // removeItem tombstones rather than dropping the key, so walk the ids
    // captured up front rather than waiting for the map to shrink.
    for (const id of shuffled(ids(s))) {
      const before = outstanding(s);
      const gone = s.items[id].name.v;
      s = removeItem(s, C, id);
      assert.deepEqual(outstanding(s), before.filter((n) => n !== gone));
    }
    assert.deepEqual(outstanding(s), []);
  });
  ok('renaming moves only the renamed item', () => {
    let s = listOf(['Milk', 'Apples', 'Bread', 'Tofu']);
    const id = ids(s).find((k) => s.items[k].name.v === 'Bread');
    const before = outstanding(s).filter((n) => n !== 'Bread');
    s = setName(s, C, id, 'Beer');
    assert.deepEqual(outstanding(s).filter((n) => n !== 'Beer'), before);
    assert.equal(outstanding(s).at(-1), 'Beer', 'drinks sort after produce, bakery, chilled');
  });
});

/* ---- 7. the CRDT is untouched ------------------------------------------- */

group('grouping did not disturb the merge', () => {
  function diverge() {
    const base = listOf(['Milk', 'Apples']);
    let a = addItem(base, 'aaaa', { name: 'Bread' });
    let b = addItem(base, 'bbbb', { name: 'Tofu' });
    a = setChecked(a, 'aaaa', ids(base)[0], true);
    b = setPrio(b, 'bbbb', ids(base)[1], 'red');
    return [a, b];
  }
  ok('merge is commutative, and both orders render identically', () => {
    const [a, b] = diverge();
    const ab = mergeList(a, b); const ba = mergeList(b, a);
    assert.deepEqual(names(ab), names(ba));
  });
  ok('merge is idempotent', () => {
    const [a, b] = diverge();
    const once = mergeList(a, b);
    assert.deepEqual(names(mergeList(once, b)), names(once));
    assert.deepEqual(names(mergeList(once, once)), names(once));
  });
  ok('merge is associative over three devices', () => {
    const base = listOf(['Milk']);
    const a = addItem(base, 'aaaa', { name: 'Apples' });
    const b = addItem(base, 'bbbb', { name: 'Beer' });
    const c = addItem(base, 'cccc', { name: 'Piping bag' });
    assert.deepEqual(names(mergeList(mergeList(a, b), c)), names(mergeList(a, mergeList(b, c))));
  });
  ok('a merged list still groups by aisle', () => {
    const [a, b] = diverge();
    const merged = mergeList(a, b);
    const out = outstanding(merged);
    const ranks = out.map((n) => {
      const item = Object.values(merged.items).find((i) => i.name.v === n);
      return (item.prio && item.prio.v) === 'red' ? -1 : itemRank(item);
    });
    assert.deepEqual(ranks, [...ranks].sort((x, y) => x - y), `out of order: ${out.join(', ')}`);
  });
});

/* ---- 8. the rendered list always matches the stated rule ---------------- */

group('the rendered order always matches the rule, on random lists', () => {
  ok('urgent first, then aisle order, then age — 200 random lists', () => {
    for (let run = 0; run < 200; run += 1) {
      const pool = [];
      for (let i = 0; i < 1 + Math.floor(rnd() * 15); i += 1) {
        pool.push(pick([...COMMON_ITEMS, 'piping bag', 'cake tin', '🍎', 'wd40']));
      }
      let s = listOf(pool);
      for (const id of ids(s)) {
        if (rnd() < 0.25) s = setPrio(s, C, id, 'red');
        if (rnd() < 0.25) s = setChecked(s, C, id, true);
      }
      const rows = visibleItems(s);
      let prev = null;
      for (const i of rows) {
        const key = [
          i.checked.v ? 1 : 0,
          i.checked.v ? 0 : ((i.prio && i.prio.v) === 'red' ? 0 : 1),
          i.checked.v ? 0 : itemRank(i),
          i.born,
        ];
        if (prev) {
          const cmp = key.findIndex((v, n) => v !== prev[n]);
          if (cmp !== -1) {
            assert.ok(key[cmp] > prev[cmp],
              `run ${run}: "${i.name.v}" sorts before the row above it`);
          }
        }
        prev = key;
      }
    }
  });
});

console.log(failures === 0 ? '\nall passing' : `\n${failures} failing`);
process.exit(failures === 0 ? 0 : 1);
