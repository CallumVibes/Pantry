/*
 * Bundles the app's runtime dependencies into vendor/, then points index.html
 * and the service worker at them.
 *
 * Run by .github/workflows/vendor.yml, which has the network access this
 * needs. Idempotent: safe to re-run on an already-vendored tree, which is how
 * you pick up a version bump.
 *
 *   node vendor/build.mjs          # bundle and rewrite
 *   node vendor/build.mjs --check  # verify the tree is vendored, change nothing
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');

// Pinned to what index.html imported from esm.sh. Change here, re-run, review.
const DEPS = {
  preact: '10.23.1',
  htm: '3.1.1',
  'nostr-tools': '2.10.4',
  '@noble/hashes': '1.4.0',
  qrcode: '1.5.4',
  jsqr: '1.4.0',
};
const ESBUILD = '0.24.0';

// Every name index.html pulls in at startup, in the order it used to import
// them. If you add an import, add it here and to vendor/src/deps.entry.js.
const NAMES = ['h', 'render', 'useState', 'useEffect', 'useRef', 'htm',
  'SimplePool', 'finalizeEvent', 'getPublicKey', 'generateSecretKey', 'nip19',
  'nip44v2', 'sha256', 'bytesToHex', 'hexToBytes', 'utf8ToBytes'];
// Loaded on demand, not at startup. qrcode is only wanted once the share
// sheet opens and jsqr only once the camera does, and together they are more
// than half of what a cold start would otherwise parse.
const LAZY = ['jsqr', 'qrcode'];

const VENDOR_IMPORT = `import { ${NAMES.join(', ')} } from './vendor/deps.js';`;
const JSQR_IMPORT = "(await import('./vendor/jsqr.js')).default";

const read = (p) => readFileSync(join(root, p), 'utf8');
const write = (p, s) => writeFileSync(join(root, p), s);
const sh = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });

/* ---- 1. install and bundle --------------------------------------------- */
function bundle() {
  const specs = Object.entries(DEPS).map(([n, v]) => `${n}@${v}`);
  console.log('installing', specs.join(' '));
  sh('npm', ['install', '--no-save', '--no-audit', '--no-fund',
             ...specs, `esbuild@${ESBUILD}`]);

  mkdirSync(join(root, 'vendor'), { recursive: true });
  for (const [entry, out] of [['deps', 'deps'], ...LAZY.map((n) => [n, n])]) {
    console.log('bundling', entry);
    sh('npx', ['--no-install', 'esbuild', `vendor/src/${entry}.entry.js`,
      '--bundle', '--format=esm', '--platform=browser', '--target=es2020',
      '--minify', '--legal-comments=none', '--analyze',
      '--define:process.env.NODE_ENV="production"',
      `--outfile=vendor/${out}.js`]);
  }
}

/* ---- 1b. bring the web fonts in-origin ---------------------------------
 * The Google Fonts <link> is render-blocking and points at two third-party
 * hosts, so nothing paints until both answer. Measured locally, first paint
 * went from ~276ms to ~52ms with it removed -- an extreme case, since this
 * sandbox cannot reach Google at all, but the shape is real: a third party
 * decides when the app paints. It also means an offline first visit falls
 * back to system fonts, and that two Google origins see every user.
 *
 * Both families are OFL-licensed, so self-hosting is permitted. */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';   // asks for woff2

// The request the app used to make at runtime. Kept here, next to DEPS,
// because once the fonts are vendored the <link> is gone from index.html and
// a re-run has nothing left to read -- which is exactly how the first re-run
// precached nothing. Change the families or weights here and re-run.
const FONTS_CSS_URL = 'https://fonts.googleapis.com/css2'
  + '?family=Bricolage+Grotesque:opsz,wght@12..96,400;12..96,500;12..96,600;12..96,700'
  + '&family=Space+Mono:wght@400;700&display=swap';

async function vendorFonts() {
  console.log('fetching', FONTS_CSS_URL.slice(0, 72) + '...');
  const res = await fetch(FONTS_CSS_URL, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`Google Fonts returned ${res.status}`);
  let css = await res.text();
  if (!css.includes('woff2')) throw new Error('got no woff2 back -- check the User-Agent');

  mkdirSync(join(root, 'vendor/fonts'), { recursive: true });
  // Google's filenames are hashed and say nothing about which subset they
  // are -- that only appears in the comment above each @font-face. Reading
  // the filename instead is how the first attempt precached nothing at all.
  const blocks = [...css.matchAll(/\/\*\s*([a-z-]+)\s*\*\/\s*@font-face\s*\{[^}]*?url\((https:\/\/fonts\.gstatic\.com\/[^)]+\.woff2)\)[^}]*\}/g)];
  if (!blocks.length) throw new Error('could not pair any @font-face block with a subset and a url');
  const urls = new Map();                       // url -> subset
  for (const [, subset, url] of blocks) if (!urls.has(url)) urls.set(url, subset);
  console.log(`downloading ${urls.size} font files`);
  const local = [];
  for (const [u, subset] of urls) {
    const name = u.split('/').slice(-3).join('-').replace(/[^\w.-]/g, '_');
    const r = await fetch(u, { headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error(`${u} returned ${r.status}`);
    writeFileSync(join(root, 'vendor/fonts', name), Buffer.from(await r.arrayBuffer()));
    const rel = `vendor/fonts/${name}`;
    css = css.split(`url(${u})`).join(`url(${rel})`);
    local.push({ path: rel, subset });
  }
  const bySubset = local.reduce((a, f) => ({ ...a, [f.subset]: (a[f.subset] || 0) + 1 }), {});
  console.log('subsets:', JSON.stringify(bySubset));
  return { css: css.trim(), files: local };
}

/* ---- 2. point index.html at the bundles -------------------------------- */
function rewriteIndex(src, fonts) {
  // Either state: the original esm.sh block, or an earlier vendored run.
  const esmBlock = /^import[^\n]*\bfrom\s*'https:\/\/esm\.sh\/[^\n]*\n(?:import[^\n]*\bfrom\s*'https:\/\/esm\.sh\/[^\n]*\n)*/m;
  const vendored = /^import \{[^}]*\} from '\.\/vendor\/deps\.js';\n/m;

  if (esmBlock.test(src)) src = src.replace(esmBlock, VENDOR_IMPORT + '\n');
  else if (vendored.test(src)) src = src.replace(vendored, VENDOR_IMPORT + '\n');
  else throw new Error('could not find the import block in index.html');

  const jsqr = /\(await import\('(?:https:\/\/esm\.sh\/jsqr@[^']*|\.\/vendor\/jsqr\.js)'\)\)\.default/;
  if (!jsqr.test(src)) throw new Error('could not find the jsQR dynamic import');
  src = src.replace(jsqr, JSQR_IMPORT);

  if (/esm\.sh/.test(src.split('</script>')[0]))
    throw new Error('an esm.sh import survived the rewrite');

  if (fonts) {
    // Drop the two preconnects and the blocking stylesheet, and inline the
    // rewritten @font-face rules so there is no extra request at all.
    src = src.replace(/\n?<link rel="preconnect" href="https:\/\/fonts\.(googleapis|gstatic)\.com"[^>]*>/g, '')
             .replace(/\n?<link href="https:\/\/fonts\.googleapis\.com\/css2\?[^"]+" rel="stylesheet"\s*\/?>/g, '');
    if (/<link[^>]*fonts\.(googleapis|gstatic)\.com/.test(src))
      throw new Error('a Google Fonts link survived the rewrite');
    const block = /\/\* --- fonts: generated[^\n]*\n[\s\S]*?\/\* --- end fonts --- \*\//;
    if (!block.test(src)) throw new Error('could not find the generated-fonts block in the stylesheet');
    src = src.replace(block,
      '/* --- fonts: generated by vendor/build.mjs, do not edit by hand --- */\n'
      + fonts.css + '\n/* --- end fonts --- */');
  }
  return src;
}

/* ---- 3. precache the bundles, and bump the worker ---------------------- */
function rewriteSw(sw, fontFiles = []) {
  // Lazy bundles are still precached -- the saving is parse time on every
  // cold start, not download, and jsqr has always been in the shell. The
  // latin font subsets go in too so an offline first visit renders in the
  // right typeface; the rarer subsets stay same-origin but runtime-cached.
  const latin = fontFiles.filter((f) => f.subset === 'latin' || f.subset === 'latin-ext')
    .map((f) => './' + f.path);
  if (fontFiles.length && !latin.length)
    throw new Error('no latin font files were identified -- an offline first visit would fall back');
  for (const f of ['./vendor/deps.js', './vendor/jsqr.js', './vendor/qrcode.js', ...latin]) {
    if (!sw.includes(`'${f}'`)) {
      sw = sw.replace(/(\n\s*)('\.\/sw\.js',|'\.\/index\.html',|'\.\/',)/,
        `$1'${f}',$1$2`);
      if (!sw.includes(`'${f}'`)) throw new Error(`could not add ${f} to the shell`);
    }
  }
  const m = sw.match(/const CACHE_VERSION = 'v(\d+)';/);
  if (!m) throw new Error('could not find CACHE_VERSION');
  const next = Number(m[1]) + 1;
  console.log(`CACHE_VERSION v${m[1]} -> v${next}`);
  return sw.replace(m[0], `const CACHE_VERSION = 'v${next}';`);
}

/* ---- 4. refuse to ship something obviously broken ---------------------- */
function verify() {
  for (const f of ['vendor/deps.js', 'vendor/jsqr.js', 'vendor/qrcode.js']) {
    if (!existsSync(join(root, f))) throw new Error(`${f} was not produced`);
    const b = read(f);
    if (b.length < 10_000) throw new Error(`${f} is suspiciously small (${b.length} B)`);
  }
  const deps = read('vendor/deps.js');
  for (const n of NAMES)
    if (!new RegExp(`\\b${n}\\b`).test(deps))
      throw new Error(`vendor/deps.js does not export ${n}`);

  const html = read('index.html');
  if (html.includes('esm.sh/preact') || html.includes('esm.sh/nostr-tools'))
    throw new Error('index.html still imports from esm.sh');
  if (/<link[^>]*fonts\.(googleapis|gstatic)\.com/.test(html))
    throw new Error('index.html still links Google Fonts');
  if (!/@font-face/.test(html))
    throw new Error('no @font-face rules were inlined -- the app would fall back to system fonts');
  if (html.includes('QRCode.toDataURL'))
    throw new Error('the share sheet still uses the eagerly-imported QRCode');
  const fontDir = join(root, 'vendor/fonts');
  if (existsSync(fontDir)) {
    const n = readdirSync(fontDir).filter((f) => f.endsWith('.woff2')).length;
    if (!n) throw new Error('vendor/fonts holds no woff2 files');
    const sw = read('sw.js');
    const precached = readdirSync(fontDir).filter((f) => sw.includes(f)).length;
    if (!precached) throw new Error('no font file reached the service worker shell');
    console.log(`fonts: ${n} vendored, ${precached} precached`);
  }
  // The inline module must still parse once its imports are stripped.
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  new Function(script.replace(/^\s*import[\s\S]*?;\s*$/gm, ''));
  console.log('verified: bundles present, exports complete, index.html parses');
}

if (CHECK) { verify(); process.exit(0); }

bundle();
const fonts = await vendorFonts();
write('index.html', rewriteIndex(read('index.html'), fonts));
write('sw.js', rewriteSw(read('sw.js'), fonts ? fonts.files : []));
verify();
console.log('done -- review the diff before merging');
