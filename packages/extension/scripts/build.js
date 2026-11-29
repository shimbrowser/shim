#!/usr/bin/env node
// build — bundles @shimbrowser/extension into dist/, the folder Chrome loads
// ("Load unpacked") and the Web Store zip is made from:
//
//   dist/manifest.json       the manifest (static/manifest.json, version stamped)
//   dist/sw.js               the service worker
//   dist/content.js          the page runtime, registered per shim after
//   dist/vault-content.js    the page runtime for a vault shim's own world, which the
//                            worker registers as code with its token bound (vault.ts)
//   dist/shim-core.page.js   the engine: @shimbrowser/core's page bundle,
//                            built here from the same source with the same
//                            options, so it is the bundle the other hosts run
//   dist/popup.html|js       the popup
//   dist/install.html        a redirect to the settings page's Add a shim, for old links
//   dist/settings.html|js    the settings page: every shim, Add a shim, the vault, agents
//   dist/prepare.html|js     the install check, a sandboxed page (its CSP permits the syntax probe)
//   dist/attach.html|js      the attach card: a session asks, the user answers here
//   dist/ui.css              their stylesheet: Tailwind over the Shim browser's
//                            tokens (src/ui/styles/tailwind.css), compiled here
//   dist/fonts/              the brand faces that stylesheet names
//   dist/icons/              the toolbar icon, the browser's, in the manifest's sizes
//
// dist/ is what ships, so it carries no test surface. dist-test/ is the same
// folder with a worker built with SHIM_EXTENSION_TEST_BUILD on (the worker's
// `shimPageHosts` handle and the vault's test switches), and it is the one the
// real-browser harnesses load. Only sw.js differs. Nothing ships dist-test/.
//
// Every script is one self-contained IIFE for the browser platform (an
// extension page's <script> and a content script resolve no imports).
// @shimbrowser/core is bundled from its TypeScript source (the "shim-source"
// export condition), so this needs no prior core build.
//
//   npm run build -w @shimbrowser/extension

const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const PKG_ROOT = path.join(__dirname, '..');
const SRC = path.join(PKG_ROOT, 'src');
const STATIC = path.join(PKG_ROOT, 'static');
const DIST = path.join(PKG_ROOT, 'dist');
const TEST_DIST = path.join(PKG_ROOT, 'dist-test');

const ENTRIES = {
  sw: 'sw.ts',
  content: 'content.ts',
  'vault-content': 'vault-content.ts',
  popup: 'popup/main.tsx',
  prepare: 'prepare.ts',
  attach: 'attach/main.tsx',
  settings: 'settings/main.tsx',
};

/** The React pages. */
const PAGE_ENTRIES = new Set(['popup', 'attach', 'settings']);

const UI_CSS = path.join(SRC, 'ui', 'styles', 'tailwind.css');

/**
 * The pages' stylesheet: Tailwind compiled over the classes the React sources
 * name (its own scanner, as the Shim browser's Vite plugin runs it), minified.
 */
async function buildCss() {
  const { compile, optimize } = require('@tailwindcss/node');
  const { Scanner } = require('@tailwindcss/oxide');
  const base = path.dirname(UI_CSS);
  const compiler = await compile(fs.readFileSync(UI_CSS, 'utf8'), { base, onDependency: () => {} });
  const scanner = new Scanner({ sources: compiler.sources.map((s) => ({ ...s, base: s.base ?? base })) });
  const css = compiler.build(scanner.scan());
  return optimize(css, { minify: true }).code;
}

function coreBuild() {
  const coreRoot = path.dirname(require.resolve('@shimbrowser/core/package.json'));
  return require(path.join(coreRoot, 'scripts', 'build.js'));
}

// A manifest version is up to four dot-separated integers: "0.7.0-dev" → "0.7.0".
function manifestVersion(version) {
  return String(version).replace(/[-+].*$/, '');
}

function scriptOptions(pkg, testBuild) {
  return {
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome135',
    conditions: ['shim-source'],
    // Folds the flag's dead branches. Without it `if (false) { ... }` stays in
    // the output and tree shaking keeps everything the branch names.
    minifySyntax: true,
    sourcemap: false,
    legalComments: 'inline',
    // The pages are React (automatic runtime), built for production.
    jsx: 'automatic',
    define: { ...{ SHIM_EXTENSION_VERSION: JSON.stringify(pkg.version), SHIM_EXTENSION_TEST_BUILD: String(testBuild) }, 'process.env.NODE_ENV': '"production"' },
    logLevel: 'warning',
  };
}

async function buildExtension() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.rmSync(TEST_DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });

  const entries = (names) => Object.fromEntries(names.map((name) => [name, path.join(SRC, ENTRIES[name])]));
  const pages = Object.keys(ENTRIES).filter((name) => PAGE_ENTRIES.has(name));
  await esbuild.build({ ...scriptOptions(pkg, false), entryPoints: entries(Object.keys(ENTRIES).filter((name) => !PAGE_ENTRIES.has(name))), outdir: DIST });
  // The pages carry React and Radix, whose production builds ship unminified:
  // minified, each is a fraction of the size. The worker and the runtimes stay
  // readable.
  await esbuild.build({ ...scriptOptions(pkg, false), minify: true, entryPoints: entries(pages), outdir: DIST });

  // The engine, from core's own bundle options (one IIFE, global ShimCore,
  // no Node builtin): the same bytes core's dist/ holds.
  const core = coreBuild();
  await esbuild.build(core.pageBundleOptions({ outfile: path.join(DIST, core.PAGE_BUNDLE_FILE) }));

  // Everything static as it is (icons/ included), then the manifest with
  // the package version stamped in.
  fs.cpSync(STATIC, DIST, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(STATIC, 'manifest.json'), 'utf8'));
  manifest.version = manifestVersion(pkg.version);
  fs.writeFileSync(path.join(DIST, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(DIST, 'ui.css'), await buildCss());

  // The harnesses' copy: everything above, with the test worker over sw.js.
  fs.cpSync(DIST, TEST_DIST, { recursive: true });
  await esbuild.build({
    ...scriptOptions(pkg, true),
    entryPoints: [path.join(SRC, ENTRIES.sw)],
    outfile: path.join(TEST_DIST, 'sw.js'),
  });
  return DIST;
}

module.exports = { buildExtension, manifestVersion, ENTRIES, DIST, TEST_DIST };

if (require.main === module) {
  const lock = require(path.join(path.dirname(require.resolve('@shimbrowser/core/package.json')), 'scripts', 'build-lock.js'));
  let release;
  try {
    release = lock.acquireBuildLock({ owner: 'build', start: __dirname });
  } catch (err) {
    lock.exitIfRefused(err);
    throw err;
  }
  buildExtension().finally(release).then((dist) => {
    console.log(`@shimbrowser/extension: built → ${path.relative(process.cwd(), dist) || '.'}`);
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
