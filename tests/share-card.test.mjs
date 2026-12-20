/*
 * How a share link looks when it arrives.
 *
 * The worry about a share link is not that it is long, it is that sixty
 * random characters with nothing around them read as something to be wary
 * of. A shorter key looks exactly as alarming, so the fix is framing: a card
 * in the chat app, and a sentence in front of the link.
 *
 * The card is drawn from Open Graph tags by a scraper that fetches this page.
 * It never sees the #k= fragment — browsers do not send one — so the card is
 * identical for everybody and the key is not involved.
 *
 * Run: node tests/share-card.test.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'index.html'), 'utf8');
const head = src.slice(0, src.indexOf('</head>'));
const cname = readFileSync(join(root, 'CNAME'), 'utf8').trim();

let failures = 0;
function group(name, body) { console.log(`\n${name}`); body(); }
function ok(label, fn) {
  try { fn(); console.log(`  ok   ${label}`); }
  catch (e) { failures += 1; console.log(`  FAIL ${label}\n       ${e.message}`); }
}

const meta = (p) => {
  const m = new RegExp(`property="${p}" content="([^"]*)"`).exec(head);
  return m && m[1];
};

group('the page says what it is to a scraper', () => {
  for (const p of ['og:type', 'og:title', 'og:description', 'og:url', 'og:image']) {
    ok(`${p} is set and not empty`, () => {
      const v = meta(p);
      assert.ok(v, `${p} missing`);
      assert.ok(v.trim().length > 0, `${p} empty`);
    });
  }
  ok('the description reads as reassurance, not as a spec', () => {
    const d = meta('og:description');
    assert.ok(d.length > 30, `too short to be a sentence: ${d}`);
    assert.ok(!/nsec|relay|nostr|key|crdt/i.test(d), `mentions the plumbing: ${d}`);
  });
});

group('the card survives being hosted where it is hosted', () => {
  const origin = (p) => {
    const m = /^(https?:\/\/[^/]+)/.exec(meta(p) || '');
    return m && m[1];
  };
  ok('og:url and og:image are absolute', () => {
    // Scrapers vary on resolving relative URLs, so these are spelled out —
    // which makes them exactly what a move to another domain leaves behind.
    assert.ok(origin('og:url'), `og:url is not absolute: ${meta('og:url')}`);
    assert.ok(origin('og:image'), `og:image is not absolute: ${meta('og:image')}`);
  });
  ok('they agree with each other', () => {
    assert.equal(origin('og:url'), origin('og:image'));
  });
  ok('and with the domain in CNAME, so a half-done move fails here', () => {
    assert.equal(origin('og:url'), `https://${cname}`,
      `CNAME says ${cname}, og:url says ${origin('og:url')}`);
  });
  ok('og:image points at a file that exists', () => {
    const path = meta('og:image').replace(/^https?:\/\/[^/]+\//, '');
    readFileSync(join(root, path));
  });
});

group('sharing sends a sentence, not only a key', () => {
  ok('the system share sheet is given text as well as a url', () => {
    assert.match(src, /navigator\.share\(\{[^}]*text:[^}]*url[^}]*\}\)/);
  });
  ok('there is a clipboard fallback where no share sheet exists', () => {
    const fn = src.slice(src.indexOf('nativeShare:'), src.indexOf('nativeShare:') + 700);
    assert.ok(fn.includes('clipboard.writeText'), 'no fallback');
  });
  ok('a cancelled share is not reported as a failure', () => {
    const fn = src.slice(src.indexOf('nativeShare:'), src.indexOf('nativeShare:') + 700);
    assert.ok(/Abort/.test(fn), 'an abort would be treated as an error');
  });
});

console.log(failures === 0 ? '\nall passing' : `\n${failures} failing`);
process.exit(failures === 0 ? 0 : 1);
