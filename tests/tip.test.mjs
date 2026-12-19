/*
 * The tip line in the help sheet.
 *
 * A wrong character in a Bitcoin address sends money nowhere recoverable, and
 * nothing else in this repo would notice. So the on-chain address is checked
 * against its real bech32 checksum rather than a shape regex: that catches a
 * single transposed character, which is exactly the mistake a human makes
 * copying an address between a wallet and a source file.
 *
 * The line is also meant to stay quiet, so the guards that let it be removed
 * by blanking a constant are pinned too.
 *
 * Run: node tests/tip.test.mjs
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
const app = new Function(`${stub}${logic}\nreturn { LIGHTNING_ADDRESS, ONCHAIN_ADDRESS };`)();
const { LIGHTNING_ADDRESS, ONCHAIN_ADDRESS } = app;

let failures = 0;
function group(name, body) { console.log(`\n${name}`); body(); }
function ok(label, fn) {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (e) { failures += 1; console.log(`  FAIL ${label}\n       ${e.message}`); }
}

/* ---- bech32, BIP-173 ---------------------------------------------------- */
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) if ((b >> i) & 1) chk ^= GEN[i];
  }
  return chk;
}
function hrpExpand(hrp) {
  const out = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}
function bech32Check(addr) {
  if (typeof addr !== 'string' || addr !== addr.toLowerCase()) return 'not lowercase';
  if (addr.length < 14 || addr.length > 74) return `length ${addr.length}`;
  const pos = addr.lastIndexOf('1');
  if (pos < 1) return 'no separator';
  const hrp = addr.slice(0, pos);
  const chars = [...addr.slice(pos + 1)];
  if (chars.length < 6) return 'data part too short';
  const data = chars.map((c) => CHARSET.indexOf(c));
  if (data.some((d) => d === -1)) return 'character outside the bech32 charset';
  const chk = polymod(hrpExpand(hrp).concat(data));
  if (chk === 1) return { ok: true, encoding: 'bech32', hrp, version: data[0] };
  if (chk === 0x2bc830a3) return { ok: true, encoding: 'bech32m', hrp, version: data[0] };
  return 'checksum does not verify';
}

group('the bech32 checker itself is right', () => {
  ok('accepts the BIP-173 reference address', () => {
    const r = bech32Check('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
    assert.equal(r.ok, true, JSON.stringify(r));
  });
  ok('rejects the same address with one character changed', () => {
    const r = bech32Check('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5');
    assert.notEqual(r.ok, true);
  });
  ok('rejects an address with a character outside the charset', () => {
    assert.notEqual(bech32Check('bc1qb508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4').ok, true);
  });
});

group('the on-chain address is a real, spendable-to address', () => {
  ok('it is present and lowercase with no stray whitespace', () => {
    assert.equal(typeof ONCHAIN_ADDRESS, 'string');
    assert.ok(ONCHAIN_ADDRESS.length > 0, 'empty');
    assert.equal(ONCHAIN_ADDRESS, ONCHAIN_ADDRESS.trim());
    assert.equal(ONCHAIN_ADDRESS, ONCHAIN_ADDRESS.toLowerCase());
    assert.ok(!/\s/.test(ONCHAIN_ADDRESS), 'contains whitespace');
  });
  ok('it is mainnet, not testnet or regtest', () => {
    const r = bech32Check(ONCHAIN_ADDRESS);
    assert.equal(r.ok, true, String(r));
    assert.equal(r.hrp, 'bc', `human-readable part is "${r.hrp}" — that is not mainnet`);
  });
  ok('the bech32 checksum verifies', () => {
    const r = bech32Check(ONCHAIN_ADDRESS);
    assert.equal(r.ok, true, `${ONCHAIN_ADDRESS}: ${r}`);
  });
  ok('it is a witness v0 P2WPKH address of the expected length', () => {
    const r = bech32Check(ONCHAIN_ADDRESS);
    assert.equal(r.version, 0, 'witness version is not 0');
    assert.equal(r.encoding, 'bech32', 'v0 must use bech32, not bech32m');
    assert.equal(ONCHAIN_ADDRESS.length, 42, `length ${ONCHAIN_ADDRESS.length}`);
  });
  ok('every single-character corruption of it fails the check', () => {
    // If this passes, the checksum is doing its job and a typo cannot ship.
    let caught = 0; let total = 0;
    for (let i = 4; i < ONCHAIN_ADDRESS.length; i += 1) {
      for (const c of CHARSET) {
        if (c === ONCHAIN_ADDRESS[i]) continue;
        total += 1;
        const bad = ONCHAIN_ADDRESS.slice(0, i) + c + ONCHAIN_ADDRESS.slice(i + 1);
        if (bach(bad) !== true) caught += 1;
      }
    }
    function bach(a) { const r = bech32Check(a); return r.ok === true; }
    assert.equal(caught, total, `${total - caught} of ${total} corruptions slipped through`);
  });
});

group('the lightning address is well formed', () => {
  ok('it looks like user@domain', () => {
    assert.match(LIGHTNING_ADDRESS, /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i, LIGHTNING_ADDRESS);
  });
  ok('no whitespace, no uppercase surprises, not an email-looking typo', () => {
    assert.equal(LIGHTNING_ADDRESS, LIGHTNING_ADDRESS.trim());
    assert.ok(!/\s/.test(LIGHTNING_ADDRESS));
    assert.equal(LIGHTNING_ADDRESS.split('@').length, 2, 'more than one @');
  });
  ok('it is not a placeholder', () => {
    for (const bad of ['example', 'your', 'todo', 'changeme', 'xxx']) {
      assert.ok(!LIGHTNING_ADDRESS.toLowerCase().includes(bad), `looks like a placeholder: ${LIGHTNING_ADDRESS}`);
    }
  });
});

group('the tip line stays optional and quiet', () => {
  ok('both addresses are behind a guard, so blanking one hides it', () => {
    assert.match(src, /\$\{LIGHTNING_ADDRESS && html`<p class="help-tip">/);
    assert.match(src, /ONCHAIN_ADDRESS && html`/);
  });
  ok('it uses the faint ink, not an accent colour', () => {
    const rule = src.match(/\.help-tip \{[^}]*\}/);
    assert.ok(rule, 'no .help-tip rule');
    assert.match(rule[0], /--ink-faint/);
  });
  ok('it is a real button, so it is reachable by keyboard', () => {
    const matches = src.match(/<button type="button"[^>]*onClick=\$\{copy(Lightning|Onchain)\}/g) || [];
    assert.equal(matches.length, 2, `found ${matches.length} tip buttons`);
  });
  ok('the full on-chain address is not printed into the sheet', () => {
    // It is copied, not displayed: 42 characters would dominate the panel.
    const sheet = src.slice(src.indexOf('class="help-tip"'), src.indexOf('class="help-tip"') + 400);
    assert.ok(!sheet.includes(ONCHAIN_ADDRESS), 'the address is rendered in full');
  });
});

console.log(failures === 0 ? '\nall passing' : `\n${failures} failing`);
process.exit(failures === 0 ? 0 : 1);
