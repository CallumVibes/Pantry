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
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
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
  'nip44v2', 'sha256', 'bytesToHex', 'hexToBytes', 'utf8ToBytes', 'QRCode'];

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
  for (const [entry, out] of [['deps', 'deps'], ['jsqr', 'jsqr']]) {
    console.log('bundling', entry);
    sh('npx', ['--no-install', 'esbuild', `vendor/src/${entry}.entry.js`,
      '--bundle', '--format=esm', '--platform=browser', '--target=es2020',
      '--minify', '--legal-comments=none',
      '--define:process.env.NODE_ENV="production"',
      `--outfile=vendor/${out}.js`]);
  }
}

/* ---- 2. point index.html at the bundles -------------------------------- */
function rewriteIndex(src) {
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
  return src;
}

/* ---- 3. precache the bundles, and bump the worker ---------------------- */
function rewriteSw(sw) {
  for (const f of ['./vendor/deps.js', './vendor/jsqr.js']) {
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
  for (const f of ['vendor/deps.js', 'vendor/jsqr.js']) {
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
  // The inline module must still parse once its imports are stripped.
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  new Function(script.replace(/^\s*import[\s\S]*?;\s*$/gm, ''));
  console.log('verified: bundles present, exports complete, index.html parses');
}

if (CHECK) { verify(); process.exit(0); }

bundle();
write('index.html', rewriteIndex(read('index.html')));
write('sw.js', rewriteSw(read('sw.js')));
verify();
console.log('done -- review the diff before merging');
