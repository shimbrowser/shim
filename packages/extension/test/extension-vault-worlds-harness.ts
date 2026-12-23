// Handler shims in their own authenticated worlds (vault.ts, vault-sync.ts,
// the worker's principals), in the built extension in a real Chromium with
// user scripts allowed. The same path also isolates secret-bearing shims.
//
// Covers: every executable shim gets a `shimv:` registration in its own world,
// JS isolation between three ordinary handler shims, a malicious handler that
// cannot downgrade to the tokenless principal or read and forge another shim's
// storage, settings, fetch, events, bundle or port, a token that answers only
// for its own shim, a forged token and
// a silent port refused, fresh-document-only boot (a vault world is never
// injected into an open page; it comes with the next load), token rotation
// (the old document's world torn down, the old token refused, the next load
// back), disable and enable, admission refusing the 9th overlapping vault
// shim (said in the popup over the page), and an interrupted reconcile recovered fail
// closed (no vault shim runs while the accounting is unknown).
//
//   npx playwright install chromium   (full Chromium: extensions need it)
//   node out/packages/extension/test/extension-vault-worlds-harness.js

import path from 'path';
import type { BrowserContext, Page } from 'playwright';
import type { PreviewRule } from '@shimbrowser/core/page-host';
import { workDir, extensionCopy, fixtureServer, shimWriter, css, launch, workerOf, installer, configureExtension, settingsOf, popupOver, rowOf, settle, sleep } from './smoke-helpers';
import { proxyHost } from './host-proxy';

let failures = 0;
let passes = 0;
function check(label: string, cond: boolean, detail?: unknown): void {
  if (cond) { passes++; console.log(`  ✓ ${label}`); return; }
  failures++;
  console.error(`  ✗ ${label}${detail !== undefined ? ' — ' + JSON.stringify(detail) : ''}`);
}

/** A handler that stores its tag, plants a world global, and mounts a badge saying what it read back. */
function badgeHandler(tag: string): string {
  return `module.exports = async function badge({ anchor, api }) {
  globalThis.__vaultMark = ${JSON.stringify(tag)};
  await api.storage.set('k', ${JSON.stringify(tag)});
  const read = await api.storage.get('k');
  const el = document.createElement('span');
  el.className = 'vw-badge vw-' + ${JSON.stringify(tag)};
  el.textContent = ${JSON.stringify(tag)} + ':' + String(read);
  anchor.appendChild(el);
  return el;
};`;
}

interface Summary { id: string; name: string; vault?: { overlapping: string[] | null } }

async function main(): Promise<void> {
  console.log('\n=== extension vault worlds harness ===\n');
  const work = workDir('shim-extension-vault-');
  const ext = extensionCopy(work, ['*://127.0.0.1/*']);
  const { origin, close: closeServer } = await fixtureServer();
  const shimFile = shimWriter(work);
  const fileFor = (tag: string): string => shimFile(`vw-${tag}`, `Vault ${tag}`, [
    { id: 'badge', anchor: css('#cfg'), mutations: [{ kind: 'script', handler: 'badge' }] },
  ], {}, { badge: badgeHandler(tag) });

  const profile = path.join(work, 'profile');
  let ctx: BrowserContext = await launch(ext, profile);
  let { worker, extId } = await workerOf(ctx);
  check('allowing user scripts answers ok', (await configureExtension(ctx, extId, { userScriptsAccess: true })) === 'ok');
  await ctx.close();
  ctx = await launch(ext, profile);
  ({ worker, extId } = await workerOf(ctx));
  const errors: string[] = [];
  ctx.on('weberror', (e) => errors.push(String(e.error())));

  const { installAll } = installer(ctx, extId);
  for (const tag of ['A', 'B', 'plain']) await installAll(fileFor(tag));

  const ask = async <T>(msg: unknown): Promise<T> => {
    const popup = await settingsOf(ctx, extId);
    try { return await popup.evaluate((m) => chrome.runtime.sendMessage(m), msg) as T; } finally { await popup.close(); }
  };
  const list = async (): Promise<Summary[]> => (await ask<{ shims: Summary[] }>({ type: 'shims.list' })).shims;
  const idOf = async (name: string): Promise<string> => (await list()).find((s) => s.name === name)?.id ?? '';
  const A = await idOf('Vault A');
  const B = await idOf('Vault B');
  const PLAIN = await idOf('Vault plain');
  check('three shims installed', A !== '' && B !== '' && PLAIN !== '', { A, B, PLAIN });

  const hosts = <T>(fn: string, ...args: unknown[]): Promise<T> => worker.evaluate(([f, a]) => {
    const h = (globalThis as unknown as { shimPageHosts: Record<string, (...x: unknown[]) => unknown> }).shimPageHosts;
    return h[f as string]?.(...(a as unknown[])) as Promise<unknown>;
  }, [fn, args] as const) as Promise<T>;
  type VState = { phase: string; generations: Record<string, number>; refused: Record<string, string[]>; scripts: string[] };
  const vstate = (): Promise<VState> => hosts<VState>('vaultState');
  const userScripts = (): Promise<{ id: string; worldId?: string; js?: { file?: string; code?: string }[] }[]> => worker.evaluate(() => chrome.userScripts.getScripts());
  const badges = (page: Page): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll('.vw-badge')].map((e) => e.textContent ?? ''));
  const tabIdOf = async (page: Page): Promise<number> => {
    const url = page.url();
    const ids = await worker.evaluate((u) => chrome.tabs.query({}).then((t) => t.filter((x) => x.url === u).map((x) => x.id)), url);
    return ids[ids.length - 1] ?? -1;
  };
  /** Code run in a world of the page: the default user-script world, or a named one. */
  const inWorld = async <T>(page: Page, code: string, worldId?: string): Promise<T> => {
    const tabId = await tabIdOf(page);
    const res = await worker.evaluate(async ([id, c, w]) => {
      const out = await chrome.userScripts.execute({ target: { tabId: id }, js: [{ code: c }], ...(w ? { worldId: w } : {}) } as chrome.userScripts.UserScriptInjection);
      return out.map((r) => r.result);
    }, [tabId, code, worldId ?? ''] as const);
    return res[0] as T;
  };
  const tokenOf = async (shimId: string): Promise<string> => {
    const scripts = await userScripts();
    const code = scripts.find((s) => s.id === `shimv:${shimId}`)?.js?.[0]?.code ?? '';
    return /"token":"([A-Za-z0-9_-]+)"/.exec(code)?.[1] ?? '';
  };
  const send = (page: Page, msg: Record<string, unknown>): Promise<{ ok: boolean; error?: string; shims?: { id: string }[]; value?: unknown }> =>
    inWorld(page, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`, `v-${PLAIN}`);

  const p1 = await ctx.newPage();
  await p1.goto(`${origin}/settings-fixture`);
  console.log('before any vault world:');
  {
    const b = await settle(() => badges(p1), (x) => x.length === 3);
    check('all three handler shims run in authenticated private worlds', b.length === 3, b);
  }

  console.log('each executable shim has a world of its own:');
  {
    const s = await vstate();
    check('each has a registration at generation 1, idle', s.phase === 'idle' && s.generations[A] === 1 && s.generations[B] === 1 && s.generations[PLAIN] === 1, s);
    const regs = await userScripts();
    const vaultA = regs.find((r) => r.id === `shimv:${A}`);
    check('a private registration runs in the shim\'s own world: one code entry (the engine, then the runtime)', vaultA?.worldId === `v-${A}` && vaultA.js?.length === 1 && typeof vaultA.js[0]?.code === 'string', vaultA?.worldId);
    check('no executable shim is registered in the shared default user-script world', regs.filter((r) => r.id.startsWith('shim:')).length === 0 && regs.filter((r) => r.id.startsWith('shimv:')).length === 3, regs.map((r) => r.id));
  }

  const p2 = await ctx.newPage();
  await p2.goto(`${origin}/settings-fixture`);
  console.log('a fresh document:');
  {
    const b = await settle(() => badges(p2), (x) => x.length === 3);
    check('all three run, each in its own world', [...b].sort().join() === 'A:A,B:B,plain:plain', b);
    check('the default user-script world sees none of their globals', (await inWorld<string>(p2, 'String(globalThis.__vaultMark)')) === 'undefined');
    check('A\'s world holds its own', (await inWorld<string>(p2, 'String(globalThis.__vaultMark)', `v-${A}`)) === 'A');
    check('B\'s world holds its own', (await inWorld<string>(p2, 'String(globalThis.__vaultMark)', `v-${B}`)) === 'B');
    check('plain\'s world holds its own', (await inWorld<string>(p2, 'String(globalThis.__vaultMark)', `v-${PLAIN}`)) === 'plain');
    check('private runtimes take no shared runtime mark', !(await p2.evaluate(() => document.documentElement.hasAttribute('data-shim-runtime'))));
  }

  const tokenPlain = await tokenOf(PLAIN);
  console.log('a malicious ordinary handler:');
  {
    const storageA = await send(p2, { type: 'storage', method: 'get', shimId: A, key: 'k' });
    check('a tokenless raw message is refused rather than downgraded', storageA.ok === false && storageA.error === 'stale-token', storageA);
    const setA = await send(p2, { type: 'storage', method: 'set', shimId: A, key: 'k', value: 'forged', auth: tokenPlain });
    check('nor write it', setA.ok === false, setA);
    const settingsA = await send(p2, { type: 'settings', method: 'getAll', shimId: A, auth: tokenPlain });
    check('nor read its settings', settingsA.ok === false, settingsA);
    const fetchA = await send(p2, { type: 'fetch', shimId: A, url: `${origin}/fixture-data.json`, auth: tokenPlain });
    check('nor fetch as it', fetchA.ok === false, fetchA);
    const eventA = await send(p2, { type: 'event', shimId: A, kind: 'rule-status', payload: { ruleId: 'badge', matched: 1, path: '/' }, auth: tokenPlain });
    check('nor report its events', eventA.ok === false, eventA);
    const bundle = await send(p2, { type: 'bundle', auth: tokenPlain });
    check('its authenticated bundle lists only its own shim and handler source', bundle.ok === true && (bundle.shims ?? []).map((x) => x.id).join() === PLAIN, bundle.shims?.map((x) => x.id));
    const plain = await send(p2, { type: 'storage', method: 'get', shimId: PLAIN, key: 'k', auth: tokenPlain });
    check('control: its current token still reaches its own storage', plain.ok === true && plain.value === 'plain', plain);
    const forged = await send(p2, { type: 'storage', method: 'get', shimId: A, key: 'k', auth: 'x'.repeat(43) });
    check('a forged token is refused as stale, never read as the default world', forged.ok === false && forged.error === 'stale-token', forged);
    const forgedPlain = await send(p2, { type: 'storage', method: 'get', shimId: PLAIN, key: 'k', auth: 'x'.repeat(43) });
    check('even when the body names the attacker shim', forgedPlain.ok === false && forgedPlain.error === 'stale-token', forgedPlain);
    const portForged = await inWorld<string>(p2, `new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: 'shim-runtime' });
      const timer = setTimeout(() => resolve('open'), 2500);
      port.onMessage.addListener((m) => { clearTimeout(timer); resolve('heard:' + JSON.stringify(m)); });
      port.onDisconnect.addListener(() => { clearTimeout(timer); resolve('closed'); });
      port.postMessage({ type: 'auth', token: ${JSON.stringify('y'.repeat(43))} });
    })`, `v-${PLAIN}`);
    check('a port that offers a forged token is closed unanswered', portForged === 'closed', portForged);
    const portDowngrade = await inWorld<string>(p2, `new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: 'shim-runtime' });
      const timer = setTimeout(() => resolve('open'), 2500);
      port.onMessage.addListener((m) => { clearTimeout(timer); resolve('heard:' + JSON.stringify(m)); });
      port.onDisconnect.addListener(() => { clearTimeout(timer); resolve('closed'); });
      port.postMessage({ type: 'hello' });
    })`, `v-${PLAIN}`);
    check('a private-world port cannot downgrade itself with an isolated hello', portDowngrade === 'closed', portDowngrade);
    const portSilent = await inWorld<string>(p2, `new Promise((resolve) => {
      const port = chrome.runtime.connect({ name: 'shim-runtime' });
      port.onMessage.addListener((m) => resolve('heard:' + JSON.stringify(m)));
      port.onDisconnect.addListener(() => resolve('closed'));
      setTimeout(() => resolve('silent'), 4500);
    })`, `v-${PLAIN}`);
    check('a port that says nothing hears nothing and is closed', portSilent === 'closed', portSilent);
  }

  console.log('a vault token answers for its own shim only:');
  const tokenA1 = await tokenOf(A);
  {
    check('the token is in the registration (where only the extension reads it), 256 bits', tokenA1.length === 43);
    const own = await send(p2, { type: 'storage', method: 'get', shimId: A, key: 'k', auth: tokenA1 });
    check('A\'s token reads A\'s storage (a bearer token: it is the principal)', own.ok === true && own.value === 'A', own);
    const crossVault = await send(p2, { type: 'storage', method: 'get', shimId: B, key: 'k', auth: tokenA1 });
    check('but not B\'s', crossVault.ok === false, crossVault);
    const crossDefault = await send(p2, { type: 'storage', method: 'get', shimId: PLAIN, key: 'k', auth: tokenA1 });
    check('nor an ordinary sibling shim\'s', crossDefault.ok === false, crossDefault);
    const bundleA = await send(p2, { type: 'bundle', auth: tokenA1 });
    check('and its bundle is A alone', bundleA.ok === true && (bundleA.shims ?? []).map((x) => x.id).join() === A, bundleA.shims?.map((x) => x.id));
    const page = await send(p2, { type: 'shims.list', auth: tokenA1 });
    check('a vault token sends no page message', page.ok === false, page);
  }

  console.log('a session previewing an ordinary private-world shim:');
  {
    // The preview's inline handler reads the shim's storage, then mounts what it read.
    const peek = `async function peek({ anchor, api }) {
  const read = await api.storage.get('k');
  const el = document.createElement('span');
  el.className = 'vw-peek';
  el.textContent = 'peek:' + String(read);
  anchor.appendChild(el);
  return el;
}`;
    const previewFor = (patchId: string, key: string): PreviewRule => ({
      patchId, ruleKey: key, rule: { id: 'badge', anchor: css('#cfg'), mutations: [{ kind: 'script', handler: 'peek' }], handlers: { peek } },
    });
    const tabId = await tabIdOf(p2);
    const hostId = await hosts<string>('open', tabId);
    const host = proxyHost(worker, hostId);
    const peeks = (): Promise<string[]> => p2.evaluate(() => [...document.querySelectorAll('.vw-peek')].map((e) => e.textContent ?? ''));
    host.applyPreview(previewFor(A, 'preview:vault:badge'));
    const up = await settle(async () => ({ peeks: await peeks(), badges: await badges(p2) }), (v) => v.peeks.length === 1 && !v.badges.includes('A:A'));
    check('the hold reaches the shim\'s own world: its committed rule goes down under the preview', up.peeks.length === 1 && !up.badges.includes('A:A') && up.badges.includes('B:B'), up);
    check('an ordinary shim preview keeps its legitimate saved-storage behavior', up.peeks[0] === 'peek:A', up.peeks);
    host.removePreview('preview:vault:badge');
    const down = await settle(() => badges(p2), (b) => b.includes('A:A'));
    check('removing the preview brings the committed rule back in its world', down.includes('A:A'), down);
    const own = await send(p2, { type: 'storage', method: 'get', shimId: A, key: 'k', auth: tokenA1 });
    check('and the shim\'s saved value remains available after the preview', own.ok === true && own.value === 'A', own);
    host.applyPreview(previewFor(PLAIN, 'preview:plain:badge'));
    const plainUp = await settle(peeks, (v) => v.length === 1);
    check('control: another private-world shim\'s preview reads its saved rows', plainUp[0] === 'peek:plain', plainUp);
    host.removePreview('preview:plain:badge');
    await settle(() => badges(p2), (b) => b.includes('plain:plain'));
    await host.stop();
    await hosts('close', hostId);
  }

  console.log('rotation:');
  {
    await hosts('rotateVault', [A]);
    const s = await vstate();
    check('A moves to generation 2, B stays at 1', s.generations[A] === 2 && s.generations[B] === 1, s.generations);
    const b = await settle(() => badges(p2), (x) => !x.includes('A:A'));
    check('the open document\'s A world tears down (its token is stale); B and plain keep running', [...b].sort().join() === 'B:B,plain:plain', b);
    const old = await send(p2, { type: 'storage', method: 'get', shimId: A, key: 'k', auth: tokenA1 });
    check('the old token is refused as stale', old.ok === false && old.error === 'stale-token', old);
    const tokenA2 = await tokenOf(A);
    check('the new registration carries a new token', tokenA2.length === 43 && tokenA2 !== tokenA1);
    await p2.reload();
    const back = await settle(() => badges(p2), (x) => x.length === 3);
    check('the next load runs A again, with the new token', [...back].sort().join() === 'A:A,B:B,plain:plain', back);
  }

  console.log('disable and enable a private-world shim:');
  {
    await ask({ type: 'shims.setEnabled', id: A, enabled: false });
    const off = await settle(() => badges(p2), (x) => !x.includes('A:A'));
    check('disabling tears it down on the open page', !off.includes('A:A'), off);
    check('and unregisters its world', !(await vstate()).scripts.includes(`shimv:${A}`));
    // Enabled again from the popup over the page, which says it starts with the next load.
    const popup = await popupOver(ctx, extId, p2);
    await popup.click(`${rowOf('Vault A')} [role=switch]`);
    await popup.waitForSelector('[role=status]:has-text("Reload to apply")');
    const hint = (await popup.textContent('[role=status]:has-text("Reload to apply")')) ?? '';
    check('the popup says a private-world shim starts with the next page load, and offers the reload', hint.includes('Shims that run code or keep secrets start with the next page load.') && hint.includes('Reload 127.0.0.1'), hint);
    await popup.close();
    await sleep(1500);
    const still = await badges(p2);
    check('enabling does not inject it into the open page', !still.includes('A:A'), still);
    check('it is registered again under a new generation', ((await vstate()).generations[A] ?? 0) >= 3);
    await p2.reload();
    const back = await settle(() => badges(p2), (x) => x.includes('A:A'));
    check('the next load runs it', back.includes('A:A'), back);
  }

  console.log('admission at the per-page cap:');
  {
    const extra = ['C', 'D', 'E', 'F', 'G', 'H'];
    for (const tag of extra) await installAll(fileFor(tag));
    const ids: string[] = [A, B, PLAIN];
    for (const tag of extra) ids.push(await idOf(`Vault ${tag}`));
    const s = await vstate();
    const last = ids[ids.length - 1] ?? '';
    check('8 private worlds on one host are registered', s.scripts.length === 8 && !s.scripts.includes(`shimv:${last}`), s.scripts.length);
    check('the 9th is refused, naming the 8 it overlaps', (s.refused[last] ?? []).length === 8 && (s.refused[last] ?? [])[0] === 'Vault A', s.refused);
    const summary = (await list()).find((x) => x.id === last);
    check('the popup is told why', summary?.vault?.overlapping?.length === 8, summary?.vault);
    const p3 = await ctx.newPage();
    await p3.goto(`${origin}/settings-fixture`);
    const b = await settle(() => badges(p3), (x) => x.length === 8);
    check('a page runs the 8 admitted private shims, not the 9th', b.length === 8 && !b.includes('H:H'), b);
    const popup = await popupOver(ctx, extId, p3);
    const row = (await popup.textContent(rowOf('Vault H'))) ?? '';
    check('the popup over the page says why the 9th isn\'t running', (await popup.getAttribute(rowOf('Vault H'), 'data-status')) === 'blocked' && row.includes('too many shims that run code'), row);
    await popup.close();
    await p3.close();
    for (const tag of extra) await ask({ type: 'shims.uninstall', id: await idOf(`Vault ${tag}`) });
    check('back to three private registrations', (await vstate()).scripts.length === 3);
  }

  console.log('an interrupted reconcile:');
  {
    await p2.reload();
    await settle(() => badges(p2), (x) => x.length === 3);
    const tokenB = await tokenOf(B);
    const before = await vstate();
    await hosts('interruptVault');
    const live = await send(p2, { type: 'storage', method: 'get', shimId: B, key: 'k', auth: tokenB });
    check('while the accounting is unknown, no private-world token is honored', live.ok === false && live.error === 'stale-token', live);
    const p4 = await ctx.newPage();
    await p4.goto(`${origin}/settings-fixture`);
    const during = await settle(() => badges(p4), (x) => x.length === 0);
    await sleep(1000);
    const after = await badges(p4);
    check('a page loaded meanwhile runs no private shim (fail closed)', during.length === 0 && after.length === 0, after);
    await p4.close();
    await hosts('recoverVault');
    const s = await vstate();
    check('the next sync recovers: idle, every private shim at a new generation', s.phase === 'idle' && (s.generations[A] ?? 0) > (before.generations[A] ?? 0) && (s.generations[B] ?? 0) > (before.generations[B] ?? 0) && (s.generations[PLAIN] ?? 0) > (before.generations[PLAIN] ?? 0), { before: before.generations, after: s.generations });
    const old = await send(p2, { type: 'storage', method: 'get', shimId: B, key: 'k', auth: tokenB });
    check('no token from before the interruption is honored', old.ok === false && old.error === 'stale-token', old);
    const torn = await settle(() => badges(p2), (x) => !x.includes('B:B'));
    check('the open document\'s vault worlds are torn down', !torn.includes('A:A') && !torn.includes('B:B'), torn);
    await p2.reload();
    const back = await settle(() => badges(p2), (x) => x.length === 3);
    check('the next load runs them again', [...back].sort().join() === 'A:A,B:B,plain:plain', back);
  }

  check('no page error along the way', errors.length === 0, errors);
  await ctx.close();
  closeServer();
}

main().then(() => {
  if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
  console.log(`\nall extension vault worlds checks passed (${passes})`);
}).catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
