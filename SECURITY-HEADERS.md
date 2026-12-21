# Security headers

The policy lives in `_headers`. **GitHub Pages ignores that file**, so none of
it is applied to pantrylist.net today. This note says how to make it real and
what each line is actually buying.

## How to apply it

pantrylist.net is proxied through Cloudflare, so the headers can be set
without moving hosts: **Rules → Transform Rules → Modify Response Header**,
one static rule per header, matching all requests.

Do the CSP **in report-only first** — `Content-Security-Policy-Report-Only`
with the same value. Leave it a week, watch for violations, then switch to the
enforcing header. A `<meta http-equiv>` tag cannot do report-only and cannot
set `frame-ancestors`, which is why this is a Cloudflare job rather than an
edit to index.html.

## What the CSP is and isn't worth

`script-src 'self' 'unsafe-inline'` is weaker than it looks: the whole app is
one inline module, so inline script has to be allowed. Without a build step
there is nowhere to compute a hash, and a hash would need recomputing on every
edit.

The directive that earns its place is **`connect-src`**. It pins outbound
connections to the four relays and nothing else, so injected code cannot POST
the list to an attacker's server. Be clear about the limit, though: the relays
themselves are whitelisted, so code that already holds the household key could
still publish the list unencrypted to a relay. `connect-src` raises the cost;
it does not close the door.

`base-uri 'none'`, `object-src 'none'` and `form-action 'none'` are cheap and
close off real injection routes. `frame-ancestors 'none'` stops clickjacking
and only works as a real header.

Note `script-src` no longer needs `https://esm.sh`: the dependencies are
bundled into `vendor/` and served from this origin. That change, not the CSP,
is what removed the CDN supply-chain exposure — a CSP could never have helped
there, because esm.sh would have had to be whitelisted for the app to run.

## Still outstanding

`fonts.googleapis.com` and `fonts.gstatic.com` are allowed because the app
still loads two typefaces from Google at runtime, so those origins see every
user. Self-hosting the woff2 files would let both directives collapse to
`'self'`.
