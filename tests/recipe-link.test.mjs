/*
 * The Recipe link's requirements, checked against the markup.
 *
 * Three of them are easy to undo by accident later, and none of them fail
 * loudly when broken:
 *
 *  - It must open in a new tab. Pantry is an installed PWA, so navigating in
 *    place throws the user out of the standalone window and the way back is a
 *    force-close.
 *  - rel must carry noopener and noreferrer.
 *  - The href must come from the validated value, never from the raw synced
 *    setting — that value arrives from an event any device on the key can
 *    write.
 *
 * Run: node tests/recipe-link.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'index.html'), 'utf8');

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};

// The anchor, with its attributes, however the whitespace falls.
const anchor = src.match(/<a class="xlink"[\s\S]*?>/);

console.log('\nthe link leaves the app safely');

check('the link exists', () => assert.ok(anchor, 'no <a class="xlink"> in index.html'));

check('opens in a new tab', () => {
  assert.match(anchor[0], /target="_blank"/,
    'without target="_blank" this navigates the PWA window away from Pantry');
});

check('carries rel="noopener noreferrer"', () => {
  const rel = anchor[0].match(/rel="([^"]*)"/);
  assert.ok(rel, 'no rel attribute');
  assert.ok(rel[1].includes('noopener'), 'rel is missing noopener');
  assert.ok(rel[1].includes('noreferrer'), 'rel is missing noreferrer');
});

check('href is built from the validated value, never a raw one', () => {
  const href = anchor[0].match(/href=\$\{(withHouseholdKey\([^)]*\))\}/);
  assert.ok(href, 'href is not withHouseholdKey(...) over the store value');
  assert.match(href[1], /s\.recipesUrl/,
    'href must come from the store value, the only place safeExternalUrl is applied');
  assert.ok(!/readSetting/.test(href[1]), 'href reads the synced setting directly');
});

check('withHouseholdKey only ever decorates an already-valid URL', () => {
  // It takes the validated address and adds #k=; it must not be a second,
  // laxer path to an href.
  const fn = src.slice(src.indexOf('function withHouseholdKey'));
  const body = fn.slice(0, fn.indexOf('\nfunction '));
  assert.match(body, /new URL\(url\)/, 'it should parse, not string-concatenate');
  assert.match(body, /catch \{ return url; \}/, 'a parse failure must fall back, not throw');
});

console.log('\nthe raw setting never reaches the markup');

check('readSetting is only ever read through safeExternalUrl', () => {
  const calls = [...src.matchAll(/readSetting\s*\([^)]*\)/g)]
    // skip the declaration itself
    .filter((m) => !/function\s+$/.test(src.slice(Math.max(0, m.index - 10), m.index)));
  assert.ok(calls.length > 0, 'readSetting is never called');
  for (const m of calls) {
    const before = src.slice(Math.max(0, m.index - 40), m.index);
    assert.match(before, /safeExternalUrl\(\s*$/,
      `an unvalidated read reaches the app: ${m[0]}`);
  }
});

check('the store is seeded with the default, not an empty string', () => {
  assert.match(src, /recipesUrl:\s*DEFAULT_RECIPES_URL/,
    'before the first sync the href would otherwise be empty');
});

check('the default address is the Recipes app', () => {
  const d = src.match(/const DEFAULT_RECIPES_URL\s*=\s*'([^']+)'/);
  assert.ok(d, 'DEFAULT_RECIPES_URL not found');
  assert.equal(d[1], 'https://callumvibes.github.io/Recipes/');
});

console.log('\nplacement');

check('the link is on the list screen only', () => {
  // Everything from `function ListView` to the next top-level function.
  const start = src.indexOf('function ListView(');
  assert.ok(start > 0, 'ListView not found');
  const after = src.slice(start);
  const end = after.search(/\nfunction [A-Z]/);
  const listView = after.slice(0, end > 0 ? end : after.length);
  assert.ok(listView.includes('class="xlink"'), 'the link is not in ListView');
  const occurrences = (src.match(/class="xlink"/g) || []).length;
  assert.equal(occurrences, 1,
    `the link appears ${occurrences} times; it belongs on the main list screen only`);
});

check('it sits beside the list title, not in the right-hand group', () => {
  const left = src.match(/<div class="bar-left">([\s\S]*?)<\/div>\s*<div class="bar-right">/);
  assert.ok(left, 'bar-left / bar-right structure not found');
  assert.ok(left[1].includes('class="xlink"'), 'the link is not inside bar-left');
  assert.ok(left[1].includes('class="brand"'), 'the title is not inside bar-left');
});

console.log('\nit can be turned off');

check('the header only renders it when the toggle is on', () => {
  assert.match(src, /\$\{s\.showRecipe && html`<a class="xlink"/,
    'the link is always rendered; there is no way to hide it');
});

check('the preference is per device, not synced', () => {
  // One person wanting the link is no reason to put it on everyone's screen,
  // and a view preference should cost the synced payload nothing.
  assert.match(src, /setShowRecipe: \(on\) => \{ store\.set\(\{ showRecipe: on \}\); setMeta\('showRecipeLink', on\); \}/,
    'the toggle does not persist to per-device meta');
  assert.ok(!/setSetting\([^)]*(show|hide)RecipeLink/.test(src), 'the toggle writes to the synced state');
});

check('it is read back at boot', () => {
  assert.match(src, /recipeLinkVisible\(await getMeta\('showRecipeLink'\)/,
    'the choice would not survive a reload');
});

check('it defaults to off, because the link carries the household key', () => {
  // withHouseholdKey puts the nsec in the fragment, so showing this by
  // default would hand a new household's key to whatever origin the recipes
  // URL points at, before anyone had asked for that. Discovery lives in the
  // help sheet instead, as a plain link with no key on it.
  // recipe-link-default.test.mjs covers the rule and its migration.
  assert.match(src, /showRecipe: false/, 'the link defaults to visible');
});

console.log('\nit reads quieter than a primary button');

check('styled as an outline, not filled', () => {
  const css = src.match(/\.xlink \{([^}]*)\}/);
  assert.ok(css, '.xlink has no style rule');
  assert.match(css[1], /border:/, '.xlink has no border — it should be an outline');
  assert.ok(!/background:(?!\s*none)/.test(css[1]),
    '.xlink has a background fill; the primary buttons are the filled ones');
});

console.log(failures ? `\n${failures} failing\n` : '\nall passing\n');
process.exit(failures ? 1 : 0);
