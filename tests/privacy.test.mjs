/*
 * Is a household's list actually private?
 *
 * The claim the app makes is that only someone holding the nsec can read what
 * is on the list -- the four relays store it, and relays are public. This file
 * tries to break that claim rather than assert it.
 *
 * nostr-tools is loaded from a CDN at runtime, so it is not available here.
 * Rather than trust a stub, NIP-44 v2 is rebuilt below from the spec using
 * node:crypto alone (secp256k1 ECDH, HKDF-SHA256, ChaCha20, HMAC-SHA256),
 * which keeps this file dependency-free like the rest of the suite. It is
 * cross-checked against the padding and payload sizes that size-cap.test.mjs
 * derives independently -- if the two agree on those, this implementation is
 * faithful enough for what is tested here.
 *
 * What this file does NOT establish: the soundness of NIP-44 itself, or of
 * secp256k1. Those are upstream. What it does establish is that this app
 * never hands a relay anything it could read.
 *
 * Run: node tests/privacy.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import {
  createECDH, createHmac, createCipheriv, createDecipheriv, randomBytes,
  createHash, timingSafeEqual,
} from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'index.html'), 'utf8');

/* ---- NIP-44 v2, from the spec ------------------------------------------ */
const hmac = (key, ...data) => {
  const h = createHmac('sha256', key);
  for (const d of data) h.update(d);
  return h.digest();
};
const hkdfExtract = (ikm, salt) => hmac(salt, ikm);
function hkdfExpand(prk, info, len) {
  const out = []; let t = Buffer.alloc(0);
  for (let i = 1; out.reduce((n, b) => n + b.length, 0) < len; i++) {
    t = hmac(prk, t, info, Buffer.from([i])); out.push(t);
  }
  return Buffer.concat(out).subarray(0, len);
}
// x-only public key, lifted to the point with even y -- BIP340's convention,
// which is what a 02-prefixed compressed key means to OpenSSL.
function conversationKey(sk, pubXOnly) {
  const e = createECDH('secp256k1');
  e.setPrivateKey(Buffer.from(sk));
  const shared = e.computeSecret(Buffer.concat([Buffer.from([2]), Buffer.from(pubXOnly)]));
  return hkdfExtract(shared, Buffer.from('nip44-v2', 'utf8'));
}
function publicKey(sk) {
  const e = createECDH('secp256k1');
  e.setPrivateKey(Buffer.from(sk));
  return e.getPublicKey().subarray(1, 33);          // x only
}
function calcPaddedLen(n) {
  if (n <= 32) return 32;
  const nextPower = 1 << (Math.floor(Math.log2(n - 1)) + 1);
  const chunk = nextPower <= 256 ? 32 : nextPower / 8;
  return chunk * (Math.floor((n - 1) / chunk) + 1);
}
function messageKeys(convKey, nonce) {
  const k = hkdfExpand(convKey, nonce, 76);
  return { chachaKey: k.subarray(0, 32), chachaNonce: k.subarray(32, 44), hmacKey: k.subarray(44, 76) };
}
function chacha(key, nonce12, data) {
  const iv = Buffer.concat([Buffer.alloc(4), nonce12]);   // 32-bit LE counter at 0
  return Buffer.concat([createCipheriv('chacha20', key, iv).update(data)]);
}
function nip44Encrypt(plaintext, convKey, nonce = randomBytes(32)) {
  const pt = Buffer.from(plaintext, 'utf8');
  const padded = Buffer.alloc(2 + calcPaddedLen(pt.length));
  padded.writeUInt16BE(pt.length, 0); pt.copy(padded, 2);
  const { chachaKey, chachaNonce, hmacKey } = messageKeys(convKey, nonce);
  const ct = chacha(chachaKey, chachaNonce, padded);
  const mac = hmac(hmacKey, nonce, ct);
  return Buffer.concat([Buffer.from([2]), nonce, ct, mac]).toString('base64');
}
function nip44Decrypt(payload, convKey) {
  const b = Buffer.from(payload, 'base64');
  if (b[0] !== 2) throw new Error('unknown version');
  const nonce = b.subarray(1, 33), ct = b.subarray(33, b.length - 32), mac = b.subarray(b.length - 32);
  const { chachaKey, chachaNonce, hmacKey } = messageKeys(convKey, nonce);
  const want = hmac(hmacKey, nonce, ct);
  if (!timingSafeEqual(want, mac)) throw new Error('invalid mac');
  const padded = chacha(chachaKey, chachaNonce, ct);
  return padded.subarray(2, 2 + padded.readUInt16BE(0)).toString('utf8');
}

/* ---- the app's own derivations ----------------------------------------- */
const sha256hex = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const deriveDTag = (pubkeyHex, listName) =>
  sha256hex(`kitchenostr/v1/${pubkeyHex}/${listName}`).slice(0, 32);

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`  ok   ${name}`); }
  catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
};
const hex = (b) => Buffer.from(b).toString('hex');

/* A household, and an outsider who has everything a relay has. */
const SK = randomBytes(32);
const PK = publicKey(SK);
const CK = conversationKey(SK, PK);
const OUTSIDER = randomBytes(32);

// Things nobody but the household should be able to learn.
const SECRETS = ['Baklava', 'Piping bag', 'Yukon gold potatoes', 'pregnancy test',
                 'Chopped tomatoes', 'Oat milk'];
const LIST = JSON.stringify({
  v: 1,
  items: {
    a1: { id: 'a1', born: 1, name: { v: 'Baklava', t: 2, c: 'ab12' }, checked: { v: false, t: 2, c: 'ab12' } },
    a2: { id: 'a2', born: 1, name: { v: 'pregnancy test', t: 3, c: 'ab12' }, checked: { v: false, t: 3, c: 'ab12' } },
    a3: { id: 'a3', born: 1, name: { v: 'Yukon gold potatoes', t: 4, c: 'ab12' }, checked: { v: true, t: 4, c: 'ab12' } },
  },
  history: { 'oat milk': { name: 'Oat milk', t: 5 }, 'piping bag': { name: 'Piping bag', t: 6 } },
  settings: {},
});

/* The event exactly as _flush builds it. */
const DTAG = deriveDTag(hex(PK), 'groceries');
const EVENT = { kind: 30078, pubkey: hex(PK), created_at: 1766230000,
                tags: [['d', DTAG]], content: nip44Encrypt(LIST, CK) };

console.log('\nthe implementation above matches what the app derives independently');

// If these disagree, this file's crypto is not the app's and nothing below counts.
check('padding and payload sizes agree with the app\u2019s documented ceiling', () => {
  assert.equal(calcPaddedLen(40960), 40960, '40960 must pad to itself');
  assert.equal(calcPaddedLen(40961), 49152, 'one byte over must jump a chunk');
  const b64 = (n) => Math.ceil((1 + 32 + 2 + n + 32) / 3) * 4;
  assert.equal(b64(40960), 54704, 'should match the comment in index.html');
  assert.equal(b64(49152), 65628, 'and the rejected case');
  assert.ok(src.includes('54704') && src.includes('65628'),
    'index.html should still document these numbers');
});

check('round trips, so the implementation actually works', () => {
  assert.equal(nip44Decrypt(nip44Encrypt(LIST, CK), CK), LIST);
});

console.log('\nwhat a relay stores gives up nothing');

check('no item name survives into the stored event, in any encoding', () => {
  const blob = JSON.stringify(EVENT);
  const raw = Buffer.from(EVENT.content, 'base64');
  for (const s of SECRETS) {
    assert.ok(!blob.includes(s), `"${s}" appears in the event JSON`);
    assert.ok(!blob.toLowerCase().includes(s.toLowerCase()), `"${s}" appears case-folded`);
    assert.ok(!raw.includes(Buffer.from(s, 'utf8')), `"${s}" appears in the raw ciphertext`);
    assert.ok(!blob.includes(Buffer.from(s, 'utf8').toString('base64').replace(/=+$/, '')),
      `"${s}" appears base64-encoded`);
    assert.ok(!blob.includes(Buffer.from(s, 'utf8').toString('hex')), `"${s}" appears hex-encoded`);
  }
});

check('no structural giveaway either -- no JSON punctuation in the ciphertext', () => {
  const raw = Buffer.from(EVENT.content, 'base64');
  const printable = raw.toString('latin1');
  for (const frag of ['{"', '":', 'items', 'history', 'checked', 'born'])
    assert.ok(!printable.includes(frag), `"${frag}" is visible in the ciphertext`);
});

check('the only tag is the d tag, and it carries no list content', () => {
  assert.equal(EVENT.tags.length, 1);
  assert.deepEqual(EVENT.tags[0], ['d', DTAG]);
  // The same household with completely different contents gets the same tag,
  // so the tag cannot be a function of anything on the list.
  const other = { ...EVENT, content: nip44Encrypt(JSON.stringify({ v: 1, items: {} }), CK) };
  assert.equal(other.tags[0][1], EVENT.tags[0][1]);
});

check('the secret key is nowhere in the event', () => {
  const blob = JSON.stringify(EVENT).toLowerCase();
  assert.ok(!blob.includes(hex(SK)), 'the raw secret key leaked');
  assert.ok(!blob.includes(Buffer.from(SK).toString('base64').toLowerCase()), 'base64 of the key leaked');
  for (let i = 0; i + 8 <= 64; i += 8)                      // any 4-byte run of it
    assert.ok(!blob.includes(hex(SK).slice(i, i + 8)), 'a fragment of the key leaked');
});

console.log('\nsomebody without the key cannot read it');

check('the household key cannot be derived from the public key alone', () => {
  // A relay sees pubkey. Deriving the conversation key needs the private
  // scalar; the nearest thing an outsider can compute is a different value.
  const outsiderGuess = conversationKey(OUTSIDER, PK);
  assert.notEqual(hex(outsiderGuess), hex(CK));
  assert.throws(() => nip44Decrypt(EVENT.content, outsiderGuess), /invalid mac/);
});

check('every wrong key out of a hundred fails, and fails on the mac', () => {
  for (let i = 0; i < 100; i++) {
    const ck = conversationKey(randomBytes(32), PK);
    assert.throws(() => nip44Decrypt(EVENT.content, ck), /invalid mac/,
      'a wrong key must not decrypt');
  }
});

check('a one-bit change to the key fails too', () => {
  const near = Buffer.from(SK); near[31] ^= 1;
  assert.throws(() => nip44Decrypt(EVENT.content, conversationKey(near, PK)), /invalid mac/);
});

check('tampering with stored ciphertext is rejected, not silently accepted', () => {
  const b = Buffer.from(EVENT.content, 'base64');
  for (const i of [1, 40, Math.floor(b.length / 2), b.length - 33]) {
    const t = Buffer.from(b); t[i] ^= 0x01;
    assert.throws(() => nip44Decrypt(t.toString('base64'), CK), /invalid mac/,
      `a flipped bit at ${i} was not caught`);
  }
});

check('the right key still reads it, so this is privacy and not breakage', () => {
  const got = JSON.parse(nip44Decrypt(EVENT.content, CK));
  assert.equal(got.items.a2.name.v, 'pregnancy test');
});

console.log('\nthe stored event leaks little even to someone watching it change');

check('the same list encrypted twice looks completely different', () => {
  const a = nip44Encrypt(LIST, CK), b = nip44Encrypt(LIST, CK);
  assert.notEqual(a, b, 'a fixed nonce would let a relay spot an unchanged list');
  const ra = Buffer.from(a, 'base64'), rb = Buffer.from(b, 'base64');
  let same = 0;
  for (let i = 0; i < ra.length; i++) if (ra[i] === rb[i]) same++;
  assert.ok(same / ra.length < 0.1, 'the two payloads should not correlate');
});

// Padding buckets the length, it does not flatten it. Worth pinning what is
// actually true rather than assuming the stronger claim: a relay cannot read
// the list, but it can see roughly how big it is.
check('padding hides the exact byte count, within a bucket', () => {
  const sizeOf = (n) => nip44Encrypt(JSON.stringify({ v: 1, items: { a: n } }), CK).length;
  assert.equal(sizeOf('Milk'), sizeOf('Eggs'), 'same-length names must be indistinguishable');
  assert.equal(sizeOf('Milk'), sizeOf('Tea'), 'and so must names of differing length, in a bucket');
  assert.equal(sizeOf('Bread and jam'), sizeOf('A somewhat longer item name'),
    'two lists 14 bytes apart should still share a bucket');
});

check('the bucket is coarse enough to be worth little, but it is not nothing', () => {
  // How many distinct on-the-wire sizes a list of 1..60 items can produce.
  const sizes = new Set();
  for (let n = 1; n <= 60; n++) {
    const items = {};
    for (let i = 0; i < n; i++) items['id' + i] = { name: { v: 'Item ' + i, t: 1, c: 'ab12' } };
    sizes.add(nip44Encrypt(JSON.stringify({ v: 1, items }), CK).length);
  }
  console.log(`       60 list sizes collapse to ${sizes.size} distinct payload sizes`);
  assert.ok(sizes.size < 60, 'padding must collapse at least some sizes together');
});

console.log('\nwhat a relay can still work out -- known, and not fixed by encryption');

// These pin limitations rather than guarantees. They are here so that a
// future change that removes one is noticed, and so nobody reads "encrypted"
// as "invisible".
check('a relay can tell that a pubkey is a Pantry household', () => {
  // The d tag is sha256 over the pubkey, and the pubkey is on the event in
  // clear. So anyone holding an event can recompute the tag and check it.
  const recomputed = deriveDTag(EVENT.pubkey, 'groceries');
  assert.equal(recomputed, EVENT.tags[0][1],
    'if this ever stops matching, the enumeration note below is out of date');
});

check('a household pubkey is not linked to any personal Nostr identity', () => {
  // The household key is generated fresh, never derived from a user's own
  // nsec -- so the pubkey a relay sees identifies a list, not a person.
  assert.ok(/const createIdentity = \(\) => identityFrom\(generateSecretKey\(\)\)/.test(src),
    'a household key must be freshly generated');
  assert.ok(!/identityFrom\(.*profile|npub.*secretKey/.test(src),
    'a household must never be keyed from a personal identity');
});

check('created_at is in clear, so shopping times are visible to a relay', () => {
  assert.equal(typeof EVENT.created_at, 'number');
  assert.ok(!('content' in EVENT) || EVENT.created_at.toString().length === 10,
    'timestamps are a protocol field and cannot be hidden');
});

console.log('\nthe app itself never takes a shortcut around the cipher');

check('there is exactly one place that signs, and one that publishes', () => {
  assert.equal((src.match(/finalizeEvent\(/g) || []).length, 1,
    'there should be exactly one signing site');
  assert.equal((src.match(/this\.pool\.publish\(/g) || []).length, 1,
    'more than one publish site');
});

check('the published event is built only from the d tag and cipher output', () => {
  const m = src.match(/const tmpl = \{[\s\S]*?\};/);
  assert.ok(m, 'could not find the event template');
  assert.ok(/tags:\s*\[\[\s*'d',\s*this\.dTag\s*\]\]/.test(m[0]), 'tags must be the d tag alone');
  assert.ok(/content:\s*this\.cipher\.encrypt\(/.test(m[0]), 'content must come from encrypt');
  assert.ok(!/content:\s*JSON\.stringify/.test(src), 'something publishes unencrypted JSON');
});

check('encrypt refuses to hand back anything it has not encrypted', () => {
  const enc = src.match(/encrypt\(state\)\s*\{[\s\S]*?\}/);
  assert.ok(enc, 'could not find encrypt');
  assert.ok(/nip44v2\.encrypt\(/.test(enc[0]), 'encrypt must call nip44');
  assert.ok(!/return j\b/.test(enc[0]), 'encrypt must never return the plaintext');
});

check('a failed decrypt drops the event instead of trusting it', () => {
  const m = src.match(/_onRemote\(ev\)\s*\{[\s\S]*?\n  mutate/);
  assert.ok(m, 'could not find _onRemote');
  assert.ok(/try\s*\{[^}]*decrypt\(ev\.content\)[^}]*\}\s*catch\s*\{\s*return;?\s*\}/.test(m[0]),
    'a payload that will not decrypt must be discarded');
});

console.log('\nthe key travels only where it cannot reach a server');

check('the share link puts the key in the fragment, never the query', () => {
  const m = src.match(/getShareUrl:[^\n]*/);
  assert.ok(m, 'could not find getShareUrl');
  assert.ok(m[0].includes("'#k='"), 'the key must sit after the #');
  assert.ok(!/getShareUrl:[^\n]*\?k=/.test(src), 'a query string would be sent to the host');
});

check('a key is only ever read out of the fragment', () => {
  assert.ok(/URLSearchParams\(location\.hash\.slice\(1\)\)\.get\('k'\)/.test(src),
    'the link key must be read from location.hash');
  assert.ok(!/location\.search[^\n]*\bget\('k'\)/.test(src),
    'reading a key from the query string would mean it had reached the host');
});

check('the key is stripped from the address bar once it has been used', () => {
  assert.ok(/history\.replaceState\(null, '', location\.pathname \+ location\.search\)/.test(src),
    'the fragment should not be left in the address bar');
});

check('the service worker never caches a URL carrying a key', () => {
  const sw = readFileSync(join(root, 'sw.js'), 'utf8');
  assert.ok(!sw.includes('k='), 'the shell list must not mention a key');
  assert.ok(!/location\.hash/.test(sw), 'the worker should not look at the fragment');
});

check('handing the key to Recipes is opt-in and only over http(s)', () => {
  assert.ok(/function withHouseholdKey\(url, nsec\)/.test(src));
  assert.ok(/recipeLinkVisible\(/.test(src), 'the Recipes link must be behind a visibility check');
  const m = src.match(/function safeExternalUrl[\s\S]*?\n\}/);
  assert.ok(/u\.protocol === 'http:' \|\| u\.protocol === 'https:'/.test(m[0]),
    'a javascript: or data: target would be handed the household key');
});

console.log(failures ? `\n${failures} failing\n` : '\nall passing\n');
process.exit(failures ? 1 : 0);
