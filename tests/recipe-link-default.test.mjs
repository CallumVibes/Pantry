/*
 * When the header Recipe link is shown. (recipe-link.test.mjs covers how it
 * is rendered once visible — new tab, rel, validated href. This file is only
 * about whether it appears at all.)
 *
 * The link is not an ordinary external link: withHouseholdKey puts the
 * household nsec in its fragment, so tapping it hands the key to whatever
 * origin the recipes URL points at. That makes the default a privacy
 * decision rather than a layout one, and it is why the link is opt-in.
 *
 * The migration matters as much as the default. Earlier versions wrote
 * `hideRecipeLink`, and only ever when someone touched the toggle — so a
 * stored `false` is somebody who deliberately turned the link on, and taking
 * it away from them would be a regression. A stored `true`, or nothing at
 * all, means off.
 *
 * Run: node tests/recipe-link-default.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'index.html'), 'utf8');
const start = src.indexOf('/* --- config');
const end = src.indexOf('/* --- controller');
const logic = src.slice(start, end);

const stub = 'const getPublicKey=()=>new Uint8Array(32), nip44v2={utils:{}}, '
  + 'sha256=()=>new Uint8Array(32), nip19={}, bytesToHex=()=>"", '
  + 'hexToBytes=()=>new Uint8Array(), utf8ToBytes=()=>new Uint8Array(), '
  + 'generateSecretKey=()=>new Uint8Array(32), finalizeEvent=()=>({});\n';
const app = new Function(`${stub}${logic}\nreturn { recipeLinkVisible, withHouseholdKey, safeExternalUrl, DEFAULT_RECIPES_URL };`)();
const { recipeLinkVisible, withHouseholdKey, safeExternalUrl, DEFAULT_RECIPES_URL } = app;

let failures = 0;
function group(name, body) { console.log(`\n${name}`); body(); }
function ok(label, fn) {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (e) { failures += 1; console.log(`  FAIL ${label}\n       ${e.message}`); }
}

group('a new install does not hand its key anywhere', () => {
  ok('nothing stored means the link is hidden', () => {
    assert.equal(recipeLinkVisible(undefined, undefined), false);
  });
  ok('a fresh install with no meta at all is hidden', () => {
    assert.equal(recipeLinkVisible(null, null), false);
    assert.equal(recipeLinkVisible(undefined, null), false);
    assert.equal(recipeLinkVisible(null, undefined), false);
  });
  ok('the initial store value matches, so it cannot flash on at boot', () => {
    assert.match(src, /showRecipe:\s*false\s*\}/);
  });
});

group('an explicit choice is always honoured', () => {
  ok('turned on means on', () => {
    assert.equal(recipeLinkVisible(true, undefined), true);
    assert.equal(recipeLinkVisible(true, true), true);
    assert.equal(recipeLinkVisible(true, false), true);
  });
  ok('turned off means off, whatever the old key says', () => {
    assert.equal(recipeLinkVisible(false, false), false);
    assert.equal(recipeLinkVisible(false, undefined), false);
    assert.equal(recipeLinkVisible(false, true), false);
  });
});

group('people who already turned the link on keep it', () => {
  ok('legacy hideRecipeLink=false was a deliberate opt-in', () => {
    assert.equal(recipeLinkVisible(undefined, false), true);
  });
  ok('legacy hideRecipeLink=true stays off', () => {
    assert.equal(recipeLinkVisible(undefined, true), false);
  });
  ok('the new key wins over the legacy one', () => {
    assert.equal(recipeLinkVisible(false, false), false, 'new off should beat legacy on');
    assert.equal(recipeLinkVisible(true, true), true, 'new on should beat legacy off');
  });
  ok('odd stored values do not read as on', () => {
    for (const junk of ['true', 1, 0, '', 'yes', {}, [], NaN]) {
      assert.equal(recipeLinkVisible(junk, undefined), false, `showPref ${JSON.stringify(junk)}`);
      assert.equal(recipeLinkVisible(undefined, junk), false, `legacy ${JSON.stringify(junk)}`);
    }
  });
});

group('the setter writes the new key, not the old one', () => {
  ok('setShowRecipe stores showRecipeLink', () => {
    assert.match(src, /setShowRecipe:.*setMeta\('showRecipeLink', on\)/);
  });
  ok('nothing writes hideRecipeLink any more', () => {
    assert.ok(!/setMeta\('hideRecipeLink'/.test(src), 'still writing the legacy key');
  });
  ok('the legacy key is still read, so the migration works', () => {
    assert.match(src, /getMeta\('hideRecipeLink'\)/);
  });
});

group('discovery does not leak the key', () => {
  ok('the help sheet links to Recipes without a key', () => {
    const sheet = src.slice(src.indexOf('<h3>Recipes</h3>'), src.indexOf('<h3>Recipes</h3>') + 900);
    assert.ok(sheet.includes('href=${DEFAULT_RECIPES_URL}'), 'no plain link in the help sheet');
    assert.ok(!/href=\$\{withHouseholdKey/.test(sheet), 'the help sheet link carries the key');
  });
  ok('the keyed link is still the header one, and still gated', () => {
    assert.match(src, /\$\{s\.showRecipe && html`<a class="xlink"[\s\S]{0,120}withHouseholdKey/);
  });
  ok('withHouseholdKey without a key returns the plain url', () => {
    assert.equal(withHouseholdKey(DEFAULT_RECIPES_URL, null), DEFAULT_RECIPES_URL);
    assert.equal(withHouseholdKey(DEFAULT_RECIPES_URL, ''), DEFAULT_RECIPES_URL);
  });
  ok('withHouseholdKey puts the key in the fragment, never the query', () => {
    const u = new URL(withHouseholdKey(DEFAULT_RECIPES_URL, 'nsec1test'));
    assert.ok(u.hash.includes('nsec1test'), 'key not in the fragment');
    assert.ok(!u.search.includes('nsec1test'), 'key leaked into the query string');
  });
  ok('the help sheet says the link passes the key', () => {
    assert.match(src, /passes the household key/);
  });
});

group('the recipes url is still validated', () => {
  ok('javascript: and data: are rejected', () => {
    assert.equal(safeExternalUrl('javascript:alert(1)'), DEFAULT_RECIPES_URL);
    assert.equal(safeExternalUrl('data:text/html,x'), DEFAULT_RECIPES_URL);
  });
  ok('a blank or missing value falls back', () => {
    assert.equal(safeExternalUrl(''), DEFAULT_RECIPES_URL);
    assert.equal(safeExternalUrl(undefined), DEFAULT_RECIPES_URL);
  });
});

console.log(failures === 0 ? '\nall passing' : `\n${failures} failing`);
process.exit(failures === 0 ? 0 : 1);
