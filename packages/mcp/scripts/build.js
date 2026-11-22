#!/usr/bin/env node
// build — bundles @shimbrowser/mcp's two entry points, each into ONE
// self-contained file with the MCP SDK and @shimbrowser/core inlined, only
// Node builtins (and the optional Playwright peer) left external:
//
//   dist/shim-mcp.js   the MCP server (`shim-mcp`; the plugin's .mcp.json)
//   dist/shim.js       the command line (`shim`: pack, unpack, lint, preview,
//                      launch, mcp)
//
// One file each because the Claude Code plugin runs them from wherever the
// plugin is installed, with no node_modules beside it.
//
//   npm run build -w @shimbrowser/mcp
//
// @shimbrowser/core is bundled from its TypeScript source (the
// "shim-source" export condition), so this needs no prior core build. The
// headless driver also injects core's browser page bundle into every page it
// drives (D9); that bundle is built here from the same source and embedded as
// a string (SHIM_CORE_PAGE_BUNDLE), so the one-file plugin needs no
// node_modules to run headless either.

const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const PKG_ROOT = path.join(__dirname, '..');
const DIST = path.join(PKG_ROOT, 'dist');
const OUT_FILE = path.join(DIST, 'shim-mcp.js');
const CLI_OUT_FILE = path.join(DIST, 'shim.js');

// @shimbrowser/core's page bundle (its scripts/build.js pageBundleOptions:
// one browser-platform IIFE, global ShimCore), built in memory.
async function corePageBundle() {
  const coreRoot = path.dirname(require.resolve('@shimbrowser/core/package.json'));
  const out = await esbuild.build({
    entryPoints: [path.join(coreRoot, 'src', 'index.ts')],
    bundle: true,
    format: 'iife',
    globalName: 'ShimCore',
    platform: 'browser',
    target: 'es2022',
    sourcemap: false,
    write: false,
    logLevel: 'warning',
  });
  const file = out.outputFiles && out.outputFiles[0];
  if (!file) throw new Error('@shimbrowser/mcp: the core page bundle build produced no output');
  return file.text;
}

// The authoring guide, embedded for shim_guide / `shim guide` (src/guide.ts): SKILL.md
// minus its frontmatter, and every references/*.md by name.
function guideFiles() {
  const dir = path.join(PKG_ROOT, 'skills', 'shim-authoring');
  const main = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)+/, '');
  const references = {};
  for (const f of fs.readdirSync(path.join(dir, 'references')).filter((n) => n.endsWith('.md')).sort()) {
    references[f.slice(0, -3)] = fs.readFileSync(path.join(dir, 'references', f), 'utf8');
  }
  return { main, references };
}

async function buildMcp() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
  const pageBundle = await corePageBundle();
  fs.rmSync(DIST, { recursive: true, force: true });
  await esbuild.build({
    // Two entries, two independent bundles (no code splitting in CJS): each
    // carries its own copy of what it uses, so either runs alone.
    entryPoints: {
      [path.basename(OUT_FILE, '.js')]: path.join(PKG_ROOT, 'src', 'cli.ts'),
      [path.basename(CLI_OUT_FILE, '.js')]: path.join(PKG_ROOT, 'src', 'shim-cli.ts'),
    },
    outdir: DIST,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node26',
    conditions: ['shim-source'],
    // Playwright is an optional peer (the headless PageHost, D9): never
    // inlined, loaded at runtime only when a headless page is opened.
    // `@shimbrowser/core/page` is only a fallback lookup: this bundle embeds
    // the page bundle (SHIM_CORE_PAGE_BUNDLE).
    external: ['playwright', 'playwright-core', '@shimbrowser/core/page'],
    define: { SHIM_MCP_VERSION: JSON.stringify(pkg.version), SHIM_CORE_PAGE_BUNDLE: JSON.stringify(pageBundle), SHIM_GUIDE: JSON.stringify(guideFiles()) },
    legalComments: 'inline',
    logLevel: 'warning',
  });
  fs.chmodSync(OUT_FILE, 0o755);
  fs.chmodSync(CLI_OUT_FILE, 0o755);
  return OUT_FILE;
}

module.exports = { buildMcp, OUT_FILE, CLI_OUT_FILE };

if (require.main === module) {
  // The workspace's build lock, taken from the engine package that owns it.
  const lock = require(path.join(path.dirname(require.resolve('@shimbrowser/core/package.json')), 'scripts', 'build-lock.js'));
  let release;
  try {
    release = lock.acquireBuildLock({ owner: 'build', start: __dirname });
  } catch (err) {
    lock.exitIfRefused(err);
    throw err;
  }
  buildMcp().finally(release).then(() => console.log(`built ${[OUT_FILE, CLI_OUT_FILE].map((f) => path.relative(process.cwd(), f)).join(', ')}`), (e) => {
    console.error(e);
    process.exit(1);
  });
}
