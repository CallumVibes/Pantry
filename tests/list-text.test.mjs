/*
 * "Copy as text": the list as a plain message for someone without Pantry.
 *
 * Run: node tests/list-text.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'index.html'), 'utf8');
const start = src.indexOf('function listAsText(');
const fn = src.slice(start, src.indexOf('\n}\n', start) + 2);
const listAsText = new Function(`${fn}; return listAsText;`)();
const item = (name, qty = '', checked = false) => ({ name: { v: name }, qty: { v: qty }, checked: { v: checked } });

let failures = 0;
function ok(label, f) {
  try { f(); console.log(`  ok   ${label}`); }
  catch (e) { failures += 1; console.log(`  FAIL ${label}\n       ${e.message}`); }
}

ok('one line per item, in the order given, with quantities', () => assert.equal(
  listAsText([item('Celery', '3'), item('Bread'), item('Flour', '500g')]),
  'Shopping list\n- Celery x3\n- Bread\n- Flour (500g)'));
ok('ticked items are left out', () => assert.equal(
  listAsText([item('Bread'), item('Tofu', '', true)]), 'Shopping list\n- Bread'));
ok('nothing left to buy gives nothing', () => assert.equal(listAsText([item('Tofu', '', true)]), ''));
ok('a line break in a name cannot split an item in two', () => assert.equal(
  listAsText([item('Oat\nmilk')]), 'Shopping list\n- Oat milk'));
ok('copying it does not count as backing up the link', () => {
  const a = src.indexOf('copyListText: async');
  const body = src.slice(a, src.indexOf('\n  },', a));
  assert.ok(a > 0 && !/markActiveSaved\(|getShareUrl/.test(body));
});

console.log(failures ? `\n${failures} failing` : '\nall passing');
process.exit(failures ? 1 : 0);
