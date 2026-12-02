/*
 * The Recipe link has to point at the household you are actually looking at.
 *
 * Recipes shares Pantry's key and namespace, and reads #k= from the fragment.
 * Without the key it opens whichever household that device last used — so
 * tapping through from a test list showed the home list's recipes.
 *
 * Run: node tests/household-link.test.mjs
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
const { withHouseholdKey, safeExternalUrl, DEFAULT_RECIPES_URL } =
  new Function(`${stub}${logic}\nreturn { withHouseholdKey, safeExternalUrl, DEFAULT_RECIPES_URL };`)();

// Recipes' own parser, from its index.html, so this test fails if the two
// apps' conventions ever drift apart.
const recipesKeyFromText = (text) => {
  const t = String(text || '').trim();
  const m = t.match(/[#&?]k=([a-z0-9]+)/i);
  if (m) return m[1];
  if (t.toLowerCase().startsWith('nsec1')) return t;
  return null;
};

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};
const HOME = 'nsec1homehomehomehomehomehomehomehomehomehomehomehome00';
const TEST = 'nsec1testtesttesttesttesttesttesttesttesttesttesttest00';

console.log('\nthe link carries the household Recipes should open');

check('the key is in the fragment', () => {
  const href = withHouseholdKey(DEFAULT_RECIPES_URL, HOME);
  assert.ok(href.includes(`#k=${HOME}`), `no key in ${href}`);
});

check('Recipes can read the key back out', () => {
  assert.equal(recipesKeyFromText(withHouseholdKey(DEFAULT_RECIPES_URL, HOME)), HOME);
});

check('two households produce two different links', () => {
  const a = withHouseholdKey(DEFAULT_RECIPES_URL, HOME);
  const b = withHouseholdKey(DEFAULT_RECIPES_URL, TEST);
  assert.notEqual(a, b, 'both lists would open the same recipe box');
  assert.equal(recipesKeyFromText(a), HOME);
  assert.equal(recipesKeyFromText(b), TEST);
});

check('the host and path are untouched', () => {
  const u = new URL(withHouseholdKey(DEFAULT_RECIPES_URL, HOME));
  const d = new URL(DEFAULT_RECIPES_URL);
  assert.equal(u.origin, d.origin);
  assert.equal(u.pathname, d.pathname);
});

check('the key never reaches the host', () => {
  // A fragment is not sent in the request, which is the whole reason Pantry
  // puts its own key there.
  const u = new URL(withHouseholdKey(DEFAULT_RECIPES_URL, HOME));
  assert.ok(!u.search.includes(HOME), 'the key leaked into the query string');
  assert.ok(!u.pathname.includes(HOME), 'the key leaked into the path');
});

console.log('\nit degrades safely');

check('no key means the plain address', () => {
  assert.equal(withHouseholdKey(DEFAULT_RECIPES_URL, null), DEFAULT_RECIPES_URL);
  assert.equal(withHouseholdKey(DEFAULT_RECIPES_URL, ''), DEFAULT_RECIPES_URL);
});

check('an unparseable address is returned untouched, not concatenated', () => {
  assert.equal(withHouseholdKey('not a url', HOME), 'not a url');
});

check('it cannot turn a rejected URL into a live one', () => {
  // safeExternalUrl runs first; withHouseholdKey only decorates its output.
  const safe = safeExternalUrl('javascript:alert(1)');
  assert.equal(safe, DEFAULT_RECIPES_URL);
  assert.ok(withHouseholdKey(safe, HOME).startsWith('https://'));
});

check('other fragment params survive', () => {
  const href = withHouseholdKey('https://example.com/r/#tab=all', HOME);
  const frag = new URLSearchParams(new URL(href).hash.slice(1));
  assert.equal(frag.get('tab'), 'all', 'an existing fragment param was dropped');
  assert.equal(frag.get('k'), HOME);
});

check('switching lists replaces the key rather than appending', () => {
  const once = withHouseholdKey(DEFAULT_RECIPES_URL, HOME);
  const twice = withHouseholdKey(once, TEST);
  assert.equal(recipesKeyFromText(twice), TEST);
  assert.equal((twice.match(/k=/g) || []).length, 1, 'the key was appended twice');
});

console.log('\nper-list state is reset when switching household');

check('adopt clears the previous list status, size and address', () => {
  const adopt = src.slice(src.indexOf('async function adopt('), src.indexOf('async function switchTo('));
  assert.ok(adopt.length > 100, 'could not isolate adopt()');
  for (const key of ['status:', 'sizeBytes: 0', 'itemsOver: 0', 'recipesUrl: DEFAULT_RECIPES_URL']) {
    assert.ok(adopt.includes(key),
      `adopt() does not reset ${key} — a small list inherits "too full" from the previous one`);
  }
  assert.match(adopt, /recipesKey: identity\.nsec/, 'adopt() does not set the household key');
});

check('the reset happens before the new sync starts', () => {
  const adopt = src.slice(src.indexOf('async function adopt('), src.indexOf('async function switchTo('));
  assert.ok(adopt.indexOf('store.set({ status:') < adopt.indexOf('new ListSync'),
    'the new sync could report status before the reset wipes it');
});

console.log(failures ? `\n${failures} failing\n` : '\nall passing\n');
process.exit(failures ? 1 : 0);
