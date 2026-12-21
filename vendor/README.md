# vendor/

The app used to import Preact, htm, nostr-tools, @noble/hashes, qrcode and
jsQR from esm.sh at runtime. Three reasons that moved in here:

1. **Supply chain.** A compromised esm.sh could serve code that reads the
   household key. A CSP cannot help with that, because esm.sh would have to be
   whitelisted for the app to run at all. Self-hosting removes the exposure.
2. **Availability.** The service worker caches the CDN response after the first
   load, so returning visitors were covered -- but a cold first visit with
   esm.sh down was a dead app.
3. **Privacy.** Every cold load sent a user's IP and referer to a third party,
   in an app whose whole pitch is that nobody sees your list.

It also means the test suite can `import` nostr-tools, which it could not
before -- `tests/privacy.test.mjs` had to rebuild NIP-44 v2 from the spec to
test the crypto at all.

## Regenerating

`vendor/deps.js` and `vendor/jsqr.js` are generated. Do not edit them.

Run the **Vendor dependencies** workflow from the Actions tab. It installs the
pinned versions, bundles them with esbuild, rewrites the imports in
`index.html`, adds the bundles to the service worker shell, bumps
`CACHE_VERSION`, and opens a PR.

To change a version, edit `DEPS` in `vendor/build.mjs` and run the workflow
again. It is idempotent -- running it on an already-vendored tree just
regenerates the bundles.

## Still on a third party

`fonts.googleapis.com` and `fonts.gstatic.com` are still fetched at runtime for
Bricolage Grotesque and Space Mono, so two origins still see every user. Self
-hosting those is a separate job: download the woff2 files, drop them in
`vendor/fonts/`, and replace the `<link>` with local `@font-face` rules.

## Dead code left behind

`sw.js` still has a cache-first branch for `esm.sh`, which nothing hits now.
Harmless, and left for a human to remove rather than have a script edit the
worker's fetch logic.
