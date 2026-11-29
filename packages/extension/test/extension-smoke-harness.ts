// The built extension (packages/extension/dist) in a real Chromium, through
// the real worker and content-script path: install a .shim through the
// settings page's Add a shim, the registration, the declarative rules and the spec
// stylesheet on the conformance fixture (apply and strict-CSP pages),
// cross-shim priority, live changes on open pages (install, disable, enable,
// remove without a reload), site access withheld and granted back from
// chrome://extensions with the page open, removal of everything, and a
// refusal. It is the real-browser gate for what
// EXTENSION_DECLARATIVE_CAPABILITIES advertises until the extension has a
// PageHost and runs the shared conformance suite; full mode has its own
// harness (extension-full-mode-harness.ts) on the same helpers.
//
// Chrome's optional-host-permission prompt is browser UI a script cannot
// click, so the extension is loaded from a copy of dist/ whose manifest
// grants the fixture host up front; everything else is the shipped code.
// Site access is then withheld and granted back the way a user does it on
// chrome://extensions (the WebUI's own developerPrivate API), which fires
// the same permissions.onRemoved / onAdded the extension listens to.
//
//   npx playwright install chromium   (full Chromium: extensions need it)
//   node out/packages/extension/test/extension-smoke-harness.js

import fs from 'fs';
import path from 'path';
import type { BrowserContext } from 'playwright';
import { pagePathKey } from '@shimbrowser/core/deploy-id';
import { STORE_DB_NAME } from '../src/store';
import {
  workDir, extensionCopy, fixtureServer, shimWriter, css, launch, workerOf, installer, configureExtension, setExtensionEnabled, settle, sleep,
  readReview, askFrom, settingsOf, listedNames, rowOf, toggleShim, popupOver,
} from './smoke-helpers';

let failures = 0;
let passes = 0;
function check(label: string, cond: boolean, detail?: unknown): void {
  if (cond) { passes++; console.log(`  ✓ ${label}`); return; }
  failures++;
  console.error(`  ✗ ${label}${detail !== undefined ? ' — ' + JSON.stringify(detail) : ''}`);
}

interface Styles { ad: string; lead: string; injected: number; grid: string; html: string }
interface StrictStyles { ad: string; target: string }

async function main(): Promise<void> {
  console.log('\n=== extension smoke harness ===\n');
  const work = workDir('shim-extension-smoke-');
  const ext = extensionCopy(work, ['*://127.0.0.1/*']);
  const { origin, setDeploy, close: closeServer } = await fixtureServer();
  const shimFile = shimWriter(work);

  const tidy = shimFile('tidy', 'Tidy fixture', [
    { id: 'hide-ad', anchor: css('#ad'), mutations: [{ kind: 'hide' }] },
    { id: 'red-lead', anchor: css('#lead'), mutations: [{ kind: 'restyle', properties: { color: 'rgb(255, 0, 0)' } }] },
    { id: 'inject', anchor: css('#inject-target'), mutations: [{ kind: 'inject-html', placement: 'after', html: '<span class="smoke-injected">injected</span>' }] },
  ], { css: '#grid { outline: 3px solid rgb(0, 128, 0) }' });
  const second = shimFile('second', 'Second fixture', [
    { id: 'blue-lead', anchor: css('#lead'), mutations: [{ kind: 'restyle', properties: { color: 'rgb(0, 0, 255)' } }] },
    { id: 'hide-html', anchor: css('#html-target'), mutations: [{ kind: 'hide' }] },
  ]);
  const strict = shimFile('strict', 'Strict fixture', [
    { id: 'hide-strict-ad', anchor: css('#strict-ad'), mutations: [{ kind: 'hide' }] },
    { id: 'red-strict', anchor: css('#strict-target'), mutations: [{ kind: 'restyle', properties: { color: 'rgb(255, 0, 0)' } }] },
  ]);
  const scoped = shimFile('scoped', 'Scoped fixture', [
    { id: 'hide-scoped', anchor: css('#scoped'), mutations: [{ kind: 'hide' }] },
  ], { match: { hosts: ['127.0.0.1'], paths: ['/paths/in/**'] } });
  const tint = shimFile('tint', 'Tint fixture', [
    { id: 'tint-scoped', anchor: css('#scoped'), mutations: [{ kind: 'restyle', properties: { color: 'rgb(0, 0, 255)' } }] },
  ]);
  const scripted = shimFile('scripted', 'Scripted', [
    { id: 'badge', anchor: css('body'), mutations: [{ kind: 'script', handler: 'badge' }] },
  ], {}, { badge: 'module.exports = function badge() { return null; };' });

  const profile = path.join(work, 'profile');
  const ctx: BrowserContext = await launch(ext, profile);
  const errors: string[] = [];
  ctx.on('weberror', (e) => errors.push(String(e.error())));
  // `worker` is reassigned when the extension is disabled and enabled again (a fresh instance, a fresh handle).
  let { worker } = await workerOf(ctx);
  const { extId } = await workerOf(ctx);
  const registered = () => worker.evaluate(() => chrome.scripting.getRegisteredContentScripts());
  const { install, installAll, commit } = installer(ctx, extId);
  // What a deletion does is asserted after the immediate uninstall (the
  // pages' Remove is undoable, and final only once its window passes).
  const uninstall = async (name?: string): Promise<void> => {
    const p = await settingsOf(ctx, extId);
    const { shims } = await askFrom<{ shims: { id: string; name: string }[] }>(p, { type: 'shims.list' });
    for (const shim of shims) if (name === undefined || shim.name === name) await askFrom(p, { type: 'shims.uninstall', id: shim.id });
    await p.close();
  };

  const fixture = await ctx.newPage();
  const styles = (): Promise<Styles> => fixture.evaluate(() => {
    const el = (id: string) => document.getElementById(id);
    return {
      ad: getComputedStyle(el('ad') as Element).display,
      lead: getComputedStyle(el('lead') as Element).color,
      injected: document.querySelectorAll('.smoke-injected').length,
      grid: getComputedStyle(el('grid') as Element).outlineColor,
      html: getComputedStyle(el('html-target') as Element).display,
    };
  });
  const settled = async (want: (s: Styles) => boolean): Promise<Styles> => {
    const deadline = Date.now() + 8000;
    let s = await styles();
    while (Date.now() < deadline && !want(s)) { await sleep(150); s = await styles(); }
    return s;
  };

  console.log('install through the page:');
  {
    const review = await install(tidy);
    check('the review is ready', review.state === 'review', review.heading);
    check('and names the shim and its site', review.name === 'Tidy fixture' && review.facts[0] === 'Runs on 127.0.0.1', review.facts);
    check('a shim without handlers says it runs no code', !review.facts.includes('Runs code on the page'), review.facts);
    check('nor that it comes with saved data', !review.facts.includes('Comes with saved data'), review.facts);
    const done = await commit(review.page);
    check('installed', done === 'Tidy fixture is added', done);
    await review.page.close();
    const regs = await registered();
    check('one content script, for the shim\'s host, engine then runtime at document_start',
      regs.length === 1 && (regs[0]?.id ?? '').startsWith('shim:') && JSON.stringify(regs[0]?.matches) === '["*://127.0.0.1/*"]'
        && JSON.stringify(regs[0]?.js) === '["shim-core.page.js","content.js"]' && regs[0]?.runAt === 'document_start', regs);
  }

  console.log('a file exported with its data says so before it is added:');
  {
    const withData = path.join(work, 'with-data.shim');
    fs.writeFileSync(withData, JSON.stringify({ format: 'shim/1', name: 'Data fixture', spec: { id: 'data', version: 1, match: { hosts: ['127.0.0.1'] }, rules: [] }, handlers: {}, userData: [{ origin: 'http://127.0.0.1', key: 'k', value: 1 }, { origin: 'http://127.0.0.1', key: 'j', value: 2 }] }));
    const review = await install(withData);
    check('the review names the saved data it brings', review.state === 'review' && review.facts.includes('Comes with saved data'), review.facts);
    await review.page.close();
  }

  console.log('Add a shim with the settings page\'s own script delayed past the sandbox:');
  {
    // The sandboxed check frame can finish before settings.js runs and its
    // one unsolicited readiness message be lost; the page then asks.
    const page = await ctx.newPage();
    await page.route('**/settings.js', async (route) => { await sleep(1500); await route.continue(); });
    await page.goto(`chrome-extension://${extId}/settings.html#add`);
    await page.setInputFiles('#add-file', second);
    const review = await readReview(page);
    check('the review still arrives (readiness asked for, not waited on)', review.state === 'review', review.heading);
    await page.close();
  }

  console.log('the declarative kinds and the spec stylesheet on /apply:');
  {
    await fixture.goto(`${origin}/apply`);
    const s = await settled((s) => s.ad === 'none' && s.lead === 'rgb(255, 0, 0)' && s.injected === 1 && s.grid === 'rgb(0, 128, 0)');
    check('hide', s.ad === 'none', s);
    check('restyle', s.lead === 'rgb(255, 0, 0)', s);
    check('inject-html', s.injected === 1, s);
    check('spec.css', s.grid === 'rgb(0, 128, 0)', s);
    check('an element no rule names is untouched', s.html !== 'none', s);
  }

  console.log('a strict style-src CSP on /strict:');
  {
    await installAll(strict);
    const strictPage = await ctx.newPage();
    await strictPage.goto(`${origin}/strict`);
    const read = (): Promise<StrictStyles> => strictPage.evaluate(() => ({
      ad: getComputedStyle(document.getElementById('strict-ad') as Element).display,
      target: getComputedStyle(document.getElementById('strict-target') as Element).color,
    }));
    const deadline = Date.now() + 8000;
    let s = await read();
    while (Date.now() < deadline && !(s.ad === 'none' && s.target === 'rgb(255, 0, 0)')) { await sleep(150); s = await read(); }
    check('hide applies under style-src \'self\'', s.ad === 'none', s);
    check('restyle applies under style-src \'self\'', s.target === 'rgb(255, 0, 0)', s);
    await strictPage.close();
  }

  console.log('live changes on an open page:');
  {
    await fixture.goto(`${origin}/apply`);
    await settled((s) => s.ad === 'none');
    await installAll(second);
    const s1 = await settled((s) => s.html === 'none');
    check('a shim installed while the page is open applies without a reload', s1.html === 'none', s1);
    check('cross-shim priority: the earlier install wins the lead colour', s1.lead === 'rgb(255, 0, 0)', s1);
    check('three registrations', (await registered()).length === 3);

    const list = await settingsOf(ctx, extId);
    await list.waitForSelector('[data-shim]');
    const names = await listedNames(list);
    check('All shims lists the shims in install order', names.join('|') === 'Tidy fixture|Strict fixture|Second fixture', names);
    const scripts = await settingsOf(ctx, extId, 'scripts');
    check('and the settings page names declarative mode', (await scripts.$('#scripts-off')) !== null);
    await scripts.close();

    await toggleShim(list, 'Tidy fixture', false);
    const s2 = await settled((s) => s.ad !== 'none' && s.lead === 'rgb(0, 0, 255)');
    check('disabling tears the shim down on the open page: hide gone', s2.ad !== 'none', s2);
    check('its stylesheet gone', s2.grid !== 'rgb(0, 128, 0)', s2);
    check('its injected node gone', s2.injected === 0, s2);
    check('and the other shim\'s restyle now shows', s2.lead === 'rgb(0, 0, 255)', s2);
    check('the registration is gone too', (await registered()).length === 2);

    await toggleShim(list, 'Tidy fixture', true);
    const s3 = await settled((s) => s.ad === 'none' && s.lead === 'rgb(255, 0, 0)');
    check('re-enabling starts it again on the open page', s3.ad === 'none' && s3.injected === 1 && s3.grid === 'rgb(0, 128, 0)', s3);
    check('with its priority over the later shim intact', s3.lead === 'rgb(255, 0, 0)', s3);
    check('registered again', (await registered()).length === 3);

    // The popup over the page: Remove is immediate, with Undo.
    let popup = await popupOver(ctx, extId, fixture);
    check('the popup opens on the fixture\'s site', (await popup.textContent('#site-host')) === '127.0.0.1');
    check('and lists the shims that run there', (await listedNames(popup)).join('|') === 'Tidy fixture|Strict fixture|Second fixture', await listedNames(popup));
    await popup.click('[aria-label="More for Second fixture"]');
    await popup.click('[role=menuitem]:has-text("Remove")');
    await popup.waitForSelector('[data-undo]');
    check('Remove takes the shim off the list at once', !(await listedNames(popup)).includes('Second fixture'));
    const sGone = await settled((s) => s.html !== 'none');
    check('and off the open page', sGone.html !== 'none' && sGone.ad === 'none', sGone);
    // Undo outlives the popup: one opened again still offers it, for each removal.
    await popup.click('[aria-label="More for Strict fixture"]');
    await popup.click('[role=menuitem]:has-text("Remove")');
    await popup.close();
    popup = await popupOver(ctx, extId, fixture);
    await popup.waitForSelector('[data-undo]');
    const undoNames = await popup.$$eval('[role=status]', (els) => els.map((e) => e.textContent ?? '').filter((t) => t.startsWith('Removed')));
    check('a reopened popup offers Undo for both removals', undoNames.length === 2 && undoNames.some((t) => t.includes('Second fixture')) && undoNames.some((t) => t.includes('Strict fixture')), undoNames);
    await popup.click('[role=status]:has-text("Strict fixture") [data-undo]');
    await popup.waitForSelector(rowOf('Strict fixture'));
    await popup.click('[role=status]:has-text("Second fixture") [data-undo]');
    await popup.waitForSelector(`${rowOf('Second fixture')} [role=switch][aria-checked="true"]`);
    const sBack = await settled((s) => s.html === 'none');
    check('Undo brings it back, enabled as it was, on the open page too', sBack.html === 'none', sBack);
    check('and registered', (await registered()).length === 3);

    // Reorder: Second fixture to the top, so its blue lead wins over Tidy's red.
    await popup.click('[aria-label="More for Tidy fixture"]');
    await popup.click('[role=menuitem]:has-text("Reorder")');
    await popup.waitForSelector('#popup-reorder');
    await popup.click('[aria-label="Move Second fixture up"]');
    await popup.click('[aria-label="Move Second fixture up"]');
    await popup.click('#popup-reorder-done');
    await popup.waitForSelector('#popup-reorder', { state: 'detached' });
    await popup.waitForSelector(rowOf('Second fixture'));
    check('Done saves the new order, top first', (await listedNames(popup)).join('|') === 'Second fixture|Tidy fixture|Strict fixture', await listedNames(popup));
    const sMoved = await settled((s) => s.lead === 'rgb(0, 0, 255)');
    check('and the open page takes it: the top shim wins the conflict', sMoved.lead === 'rgb(0, 0, 255)', sMoved);
    await popup.close();

    // Remove again and let Undo pass: the worker's own finishing pass deletes it.
    const popupAgain = await popupOver(ctx, extId, fixture);
    await popupAgain.click('[aria-label="More for Second fixture"]');
    await popupAgain.click('[role=menuitem]:has-text("Remove")');
    await popupAgain.waitForSelector('[data-undo]');
    await popupAgain.close();
    const s4 = await settled((s) => s.html !== 'none');
    check('removing tears the shim down on the open page', s4.html !== 'none' && s4.ad === 'none', s4);
    const storedShims = (): Promise<string[]> => worker.evaluate(() => new Promise<string[]>((resolve, reject) => {
      const open = indexedDB.open('shim-for-chrome');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const req = open.result.transaction('shims', 'readonly').objectStore('shims').getAll();
        req.onsuccess = () => resolve((req.result as Array<{ name: string }>).map((r) => r.name));
        req.onerror = () => reject(req.error);
      };
    }));
    check('a removal is only hidden while Undo lasts', (await storedShims()).includes('Second fixture'));
    // Chrome may hold the finishing alarm to its 30-second floor.
    const finished = await settle(storedShims, (names) => !names.includes('Second fixture'), 75_000);
    check('once Undo has passed, the finishing pass deletes it', !finished.includes('Second fixture'), finished);
    check('and it stays unregistered', (await registered()).length === 2);
    await uninstall();
    await list.reload();
    await list.waitForSelector('text=No shims yet');
    const s5 = await settled((s) => s.ad !== 'none' && s.injected === 0);
    check('the page is untouched once every shim is gone', s5.ad !== 'none' && s5.lead !== 'rgb(255, 0, 0)' && s5.injected === 0 && s5.grid !== 'rgb(0, 128, 0)', s5);
    check('nothing registered', (await registered()).length === 0);
    const stored = await worker.evaluate(() => new Promise<{ shims: number; userData: number }>((resolve, reject) => {
      const open = indexedDB.open('shim-for-chrome');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction(['shims', 'user_data'], 'readonly');
        const a = tx.objectStore('shims').count();
        const b = tx.objectStore('user_data').count();
        tx.oncomplete = () => resolve({ shims: a.result, userData: b.result });
      };
    }));
    check('the store is empty', stored.shims === 0 && stored.userData === 0, stored);
    await list.close();
  }

  console.log('cross-shim priority on an open page, two installs without a reload between them:');
  {
    await fixture.goto(`${origin}/apply`);
    await installAll(tidy);
    const a = await settled((s) => s.lead === 'rgb(255, 0, 0)');
    check('the first install applies live', a.lead === 'rgb(255, 0, 0)', a);
    await installAll(second);
    const b = await settled((s) => s.html === 'none');
    check('the second applies live', b.html === 'none', b);
    check('and the earlier install still wins the conflict (its priority did not move)', b.lead === 'rgb(255, 0, 0)', b);
    await fixture.reload();
    const c = await settled((s) => s.html === 'none' && s.lead === 'rgb(255, 0, 0)');
    check('after a reload the same shim wins', c.lead === 'rgb(255, 0, 0)' && c.html === 'none', c);
    await uninstall();
    check('both removed again', (await registered()).length === 0);
  }

  console.log('site access revoked and restored (chrome://extensions), with the page open:');
  {
    // The user's own route: the extension's site access set to "on click"
    // withholds every host (permissions.onRemoved), "on all sites" grants
    // them back (permissions.onAdded). The WebUI's developerPrivate API is
    // what the chrome://extensions page itself calls.
    const hostAccess = (value: string) => configureExtension(ctx, extId, { hostAccess: value });
    const granted = () => worker.evaluate(() => chrome.permissions.contains({ origins: ['*://127.0.0.1/*'] }));

    await fixture.goto(`${origin}/apply`);
    await installAll(tidy);
    const s0 = await settled((s) => s.ad === 'none');
    check('the shim applies', s0.ad === 'none', s0);
    check('withholding site access answers ok', (await hostAccess('ON_CLICK')) === 'ok');
    const s1 = await settled((s) => s.ad !== 'none' && s.injected === 0);
    check('access gone: the extension no longer holds the host', (await granted()) === false);
    check('access gone: the open page is torn down without a reload', s1.ad !== 'none' && s1.injected === 0 && s1.grid !== 'rgb(0, 128, 0)', s1);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (await registered()).length !== 0) await sleep(100);
    check('access gone: nothing registered', (await registered()).length === 0);

    // Access back with the shim enabled throughout and the same worker alive:
    // the registration and the open page's rules return from the grant alone.
    check('granting access back (shim still enabled) answers ok', (await hostAccess('ON_ALL_SITES')) === 'ok');
    const dBack = Date.now() + 5000;
    while (Date.now() < dBack && (await registered()).length !== 1) await sleep(100);
    check('access back: the registration returns from the grant alone', (await registered()).length === 1);
    const sBack = await settled((s) => s.ad === 'none' && s.injected === 1);
    check('access back: the open page applies again without a reload, from the grant alone', sBack.ad === 'none' && sBack.injected === 1 && sBack.grid === 'rgb(0, 128, 0)', sBack);
    await fixture.goto(`${origin}/apply`);
    const sFresh = await settled((s) => s.ad === 'none' && s.injected === 1);
    check('access back: a fresh load applies', sFresh.ad === 'none' && sFresh.injected === 1, sFresh);

    // Withheld again, for the disabled-shim case.
    check('withholding again answers ok', (await hostAccess('ON_CLICK')) === 'ok');
    await settled((s) => s.ad !== 'none' && s.injected === 0);
    const dGone = Date.now() + 5000;
    while (Date.now() < dGone && (await registered()).length !== 0) await sleep(100);
    check('withheld again: torn down and unregistered', (await registered()).length === 0 && (await styles()).ad !== 'none');
    const list = await settingsOf(ctx, extId);
    await list.waitForSelector(`${rowOf('Tidy fixture')} [role=switch][aria-checked="true"]`);
    check('the shim stays installed and enabled', (await listedNames(list)).length === 1);
    await toggleShim(list, 'Tidy fixture', false);
    check('it can still be disabled while access is withheld', true);
    check('granting access back answers ok', (await hostAccess('ON_ALL_SITES')) === 'ok');
    const d2 = Date.now() + 5000;
    while (Date.now() < d2 && !(await granted())) await sleep(100);
    check('access back: the extension holds the host again', (await granted()) === true);
    await sleep(500);
    const s2 = await styles();
    check('access back, still disabled: the page stays untouched and nothing is registered', s2.ad !== 'none' && (await registered()).length === 0, s2);
    await list.click(`${rowOf('Tidy fixture')} [role=switch]`);
    const s3 = await settled((s) => s.ad === 'none' && s.injected === 1);
    check('enabled again: the open page applies without a reload', s3.ad === 'none' && s3.injected === 1 && s3.grid === 'rgb(0, 128, 0)', s3);
    check('and the registration is back', (await registered()).length === 1);
    await hostAccess('ON_CLICK');
    await settled((s) => s.ad !== 'none');
    await uninstall();
    check('removing while access is withheld works', (await registered()).length === 0);
    await hostAccess('ON_ALL_SITES');
    await list.close();
  }

  console.log('the extension disabled and enabled again under an open page:');
  {
    await fixture.goto(`${origin}/apply`);
    await installAll(tidy);
    const s0 = await settled((s) => s.ad === 'none' && s.injected === 1);
    check('the shim applies', s0.ad === 'none' && s0.injected === 1, s0);
    const fresh = ctx.waitForEvent('serviceworker', { timeout: 15000 });
    check('disabling answers ok', (await setExtensionEnabled(ctx, extId, false)) === 'ok');
    const s1 = await settled((s) => s.ad !== 'none' && s.injected === 0);
    check('the orphaned runtime tears the shim down: hide, injected node and stylesheet gone', s1.ad !== 'none' && s1.injected === 0 && s1.grid !== 'rgb(0, 128, 0)', s1);
    check('enabling answers ok', (await setExtensionEnabled(ctx, extId, true)) === 'ok');
    worker = await fresh;
    const s2 = await settled((s) => s.ad === 'none' && s.injected === 1);
    check('the new instance takes the open page over without a reload', s2.ad === 'none' && s2.injected === 1 && s2.grid === 'rgb(0, 128, 0)', s2);
    check('one registration in the new instance', (await registered()).length === 1);

    // Disabled and enabled back to back: the old runtime's teardown and the
    // new instance's injection overlap in time, and the new engine must end
    // up with its own stylesheet, not one the old teardown removes.
    const fresh2 = ctx.waitForEvent('serviceworker', { timeout: 15000 });
    await setExtensionEnabled(ctx, extId, false);
    check('enabling again at once answers ok', (await setExtensionEnabled(ctx, extId, true)) === 'ok');
    worker = await fresh2;
    const s3 = await settled((s) => s.ad === 'none' && s.injected === 1 && s.grid === 'rgb(0, 128, 0)');
    await sleep(1500);
    const s4 = await styles();
    check('after a prompt re-enable the page carries the shim and its stylesheet, and keeps them', s3.grid === 'rgb(0, 128, 0)' && s4.ad === 'none' && s4.injected === 1 && s4.grid === 'rgb(0, 128, 0)', { s3, s4 });
    const sheets = await fixture.evaluate(() => document.querySelectorAll('style[data-shim^="patch-"]').length);
    check('one spec stylesheet in the document', sheets === 1, sheets);
    const marks = await fixture.evaluate(() => document.documentElement.getAttribute('data-shim-runtime'));
    check('the document carries the live runtime\'s mark', typeof marks === 'string' && marks.length > 0, marks);

    // A predecessor still tearing down holds the document: a runtime that
    // is new to the document waits for its mark to go before it boots. The
    // page is loaded with nothing registered, so enabling the shim injects
    // a fresh runtime into it (an existing one would only sync again).
    const popup0 = await settingsOf(ctx, extId);
    const tidySwitch = `${rowOf('Tidy fixture')} [role=switch]`;
    await popup0.waitForSelector(`${tidySwitch}[aria-checked="true"]`);
    await popup0.click(tidySwitch);
    await popup0.waitForSelector(`${tidySwitch}[aria-checked="false"]`);
    const dOff = Date.now() + 5000;
    while (Date.now() < dOff && (await registered()).length !== 0) await sleep(100);
    await fixture.goto(`${origin}/apply`);
    await sleep(300);
    check('a page loaded with nothing registered has no runtime', (await styles()).ad !== 'none' && (await fixture.evaluate(() => document.documentElement.getAttribute('data-shim-runtime'))) === null);
    await fixture.evaluate(() => document.documentElement.setAttribute('data-shim-runtime', 'lingering-predecessor'));
    await popup0.click(tidySwitch);
    await sleep(700);
    const held = await styles();
    check('while a predecessor\'s mark is on the document, the runtime waits', held.ad !== 'none', held);
    await fixture.evaluate(() => document.documentElement.removeAttribute('data-shim-runtime'));
    const released = await settled((s) => s.ad === 'none' && s.injected === 1);
    check('and boots once the mark is gone', released.ad === 'none' && released.injected === 1, released);

    // A mark that never goes (the page can write the attribute too) only
    // delays the boot: after the wait the runtime takes the document, and
    // the worker, not the mark, settles any real duplicate.
    await popup0.waitForSelector(`${tidySwitch}[aria-checked="true"]`);
    await popup0.click(tidySwitch);
    await popup0.waitForSelector(`${tidySwitch}[aria-checked="false"]`);
    const dOff2 = Date.now() + 5000;
    while (Date.now() < dOff2 && (await registered()).length !== 0) await sleep(100);
    await fixture.goto(`${origin}/apply`);
    await sleep(300);
    await fixture.evaluate(() => document.documentElement.setAttribute('data-shim-runtime', 'planted-by-the-page'));
    await popup0.click(tidySwitch);
    await sleep(1200);
    const held2 = await styles();
    check('a planted mark holds the runtime off for the wait', held2.ad !== 'none', held2);
    const booted = await settled((s) => s.ad === 'none' && s.injected === 1);
    check('and no longer: the runtime boots after the wait', booted.ad === 'none' && booted.injected === 1, booted);
    const heldMark = await fixture.evaluate(() => document.documentElement.getAttribute('data-shim-runtime'));
    check('and holds the document itself', heldMark !== null && heldMark !== 'planted-by-the-page', heldMark);
    await popup0.close();
    await uninstall();
    await settled((s) => s.ad !== 'none');
  }

  console.log('the rebase ladder persisted across a deploy:');
  {
    // The engine runs the deterministic ladder in the page and reports it;
    // the worker keeps the result. Build 1 of /deploy: the rules resolve,
    // their fingerprints are captured and kept, the page kind's baseline is
    // recorded. Build 2 renames the buy button's class (a fallback or a
    // witness re-finds it), drops the legacy link (nothing to find:
    // review), and the #ad rule, which only ever applied on /apply, misses
    // here as a wrong-page miss and is never held for review.
    const rebase = shimFile('rebase', 'Rebase fixture', [
      { id: 'refresh', anchor: css('#stable'), mutations: [{ kind: 'restyle', properties: { outline: '1px solid rgb(255, 0, 0)' } }] },
      { id: 'promote', anchor: { primary: { kind: 'css', value: 'button.buy-v1' }, fallbacks: [{ kind: 'css', value: 'button[data-sku="42"]' }] }, mutations: [{ kind: 'restyle', properties: { outline: '2px solid rgb(0, 0, 255)' } }] },
      { id: 'recover', anchor: css('button.buy-v1'), mutations: [{ kind: 'restyle', properties: { color: 'rgb(0, 128, 0)' } }] },
      { id: 'gone', anchor: css('a.legacy-link'), mutations: [{ kind: 'hide' }] },
      { id: 'elsewhere', anchor: css('#ad'), mutations: [{ kind: 'hide' }] },
    ], { intent: 'Keep the buy button easy to find.' });
    setDeploy(1);
    await installAll(rebase);
    const popupPage = () => settingsOf(ctx, extId);
    const exported = async (): Promise<{ spec: { version?: number; bundleHash?: string; rules: { id: string; anchor: { primary: { kind: string; value: string }; witness?: unknown } }[] } }> => {
      const p = await popupPage();
      const answer = await p.evaluate(() => chrome.runtime.sendMessage({ type: 'shims.list' }).then((list: { shims: { id: string; name: string }[] }) => {
        const shim = list.shims.find((s) => s.name === 'Rebase fixture');
        return shim ? chrome.runtime.sendMessage({ type: 'shims.export', id: shim.id }) : null;
      }));
      await p.close();
      const file = (answer as { file?: string } | null)?.file;
      if (!file) throw new Error('no export');
      return JSON.parse(file) as ReturnType<typeof exported> extends Promise<infer T> ? T : never;
    };
    const summaryOf = async (): Promise<{ version: number; review: { ruleId: string; reason: string }[] }> => {
      const p = await popupPage();
      const r = await p.evaluate(() => chrome.runtime.sendMessage({ type: 'shims.list' }).then((list: { shims: { name: string; version: number; review: { ruleId: string; reason: string }[] }[] }) => list.shims.find((s) => s.name === 'Rebase fixture') ?? null));
      await p.close();
      if (!r) throw new Error('no summary');
      return r as { version: number; review: { ruleId: string; reason: string }[] };
    };

    // The deploy baseline of one page kind, as the worker stored it (read from its own
    // database, from an extension page). Build 2 is judged against /deploy's baseline,
    // and the spec's bundle hash can't stand in for it: the earlier /apply visit sets
    // that before /deploy's baseline is recorded.
    const baselineOf = async (pathname: string): Promise<string | null> => {
      const p = await popupPage();
      const hash = await p.evaluate(([dbName, pathKey]) => chrome.runtime.sendMessage({ type: 'shims.list' }).then((list: { shims: { id: string; name: string }[] }) => {
        const shimId = list.shims.find((s) => s.name === 'Rebase fixture')?.id;
        return new Promise<string | null>((resolve, reject) => {
          const open = indexedDB.open(dbName);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const all = db.transaction('baselines', 'readonly').objectStore('baselines').getAll();
            all.onerror = () => { db.close(); reject(all.error); };
            all.onsuccess = () => {
              const row = (all.result as { shimId: string; pathKey: string; bundleHash: string }[]).find((r) => r.shimId === shimId && r.pathKey === pathKey);
              db.close();
              resolve(row ? row.bundleHash : null);
            };
          };
        });
      }), [STORE_DB_NAME, pagePathKey(pathname)] as const);
      await p.close();
      return hash;
    };

    const page = await ctx.newPage();
    await page.goto(`${origin}/apply`);
    await settle(() => page.evaluate(() => getComputedStyle(document.getElementById('ad') as Element).display), (d) => d === 'none');
    await page.goto(`${origin}/deploy`);
    const view1 = (): Promise<{ stable: string; buy: string; buyColor: string; legacy: string | null }> => page.evaluate(() => ({
      stable: getComputedStyle(document.getElementById('stable') as Element).outlineColor,
      buy: getComputedStyle(document.querySelector('button[data-sku="42"]') as Element).outlineColor,
      buyColor: getComputedStyle(document.querySelector('button[data-sku="42"]') as Element).color,
      legacy: (() => { const a = document.querySelector('a.legacy-link'); return a ? getComputedStyle(a).display : null; })(),
    }));
    const v1 = await settle(view1, (v) => v.stable === 'rgb(255, 0, 0)' && v.buy === 'rgb(0, 0, 255)' && v.buyColor === 'rgb(0, 128, 0)' && v.legacy === 'none');
    check('build 1: every rule applies', v1.stable === 'rgb(255, 0, 0)' && v1.buy === 'rgb(0, 0, 255)' && v1.buyColor === 'rgb(0, 128, 0)' && v1.legacy === 'none', v1);
    const kept = await settle(exported, (f) => f.spec.rules.filter((r) => r.anchor.witness).length >= 4 && typeof f.spec.bundleHash === 'string', 10000);
    check('the captured fingerprints are kept on the rules that had none', kept.spec.rules.filter((r) => r.anchor.witness).length >= 4, kept.spec.rules.map((r) => `${r.id}:${r.anchor.witness ? 'w' : '-'}`));
    check('and the page kind\'s baseline is recorded (the spec carries a bundle hash)', typeof kept.spec.bundleHash === 'string', kept.spec.bundleHash);
    check('the spec is still version 1', (kept.spec.version ?? 1) === 1 && (await summaryOf()).version === 1);
    const deployBaseline = await settle(() => baselineOf('/deploy'), (h) => h !== null, 10000);
    check('build 1\'s baseline for this page kind is recorded before the deploy', deployBaseline !== null, deployBaseline);

    setDeploy(2);
    await page.reload();
    const view2 = (): Promise<{ stable: string; buy: string; buyColor: string; hasV2: boolean }> => page.evaluate(() => ({
      stable: getComputedStyle(document.getElementById('stable') as Element).outlineColor,
      buy: getComputedStyle(document.querySelector('button.buy-v2') as Element).outlineColor,
      buyColor: getComputedStyle(document.querySelector('button.buy-v2') as Element).color,
      hasV2: document.querySelector('button.buy-v2') !== null,
    }));
    const v2 = await settle(view2, (v) => v.buy === 'rgb(0, 0, 255)' && v.buyColor === 'rgb(0, 128, 0)', 15000);
    check('build 2: the renamed button is found again by the fallback and by the fingerprint', v2.hasV2 && v2.buy === 'rgb(0, 0, 255)' && v2.buyColor === 'rgb(0, 128, 0)', v2);
    check('and the rule that still resolves keeps applying', v2.stable === 'rgb(255, 0, 0)', v2);
    const healed = await settle(exported, (f) => (f.spec.version ?? 1) >= 3, 15000);
    const promote = healed.spec.rules.find((r) => r.id === 'promote');
    const recover = healed.spec.rules.find((r) => r.id === 'recover');
    check('the rebases are kept: two versions on, the fallback promoted to primary', (healed.spec.version ?? 1) === 3 && promote?.anchor.primary.value === 'button[data-sku="42"]', { version: healed.spec.version, promote: promote?.anchor.primary });
    check('and the recovered rule carries a primary the engine resolves on the new build', recover !== undefined && recover.anchor.primary.value !== 'button.buy-v1', recover?.anchor.primary);
    check('the bundle hash advanced to the new build', typeof healed.spec.bundleHash === 'string' && healed.spec.bundleHash !== kept.spec.bundleHash, { before: kept.spec.bundleHash, after: healed.spec.bundleHash });
    const reviewed = await settle(summaryOf, (s) => s.review.length > 0, 15000);
    check('the rule whose target is gone is held for review', reviewed.review.length === 1 && reviewed.review[0]?.ruleId === 'gone', reviewed.review);
    check('with a reason in words', (reviewed.review[0]?.reason ?? '').includes('could not be found'), reviewed.review[0]?.reason);
    await sleep(2000);
    const still = await summaryOf();
    check('the rule that only ever applied on another page kind is not: a wrong-page miss', !still.review.some((r) => r.ruleId === 'elsewhere'), still.review);
    const shimId = await (async () => {
      const p = await popupPage();
      const { shims } = await askFrom<{ shims: { id: string; name: string }[] }>(p, { type: 'shims.list' });
      await p.close();
      return shims.find((x) => x.name === 'Rebase fixture')?.id ?? '';
    })();
    const all = await settingsOf(ctx, extId);
    await all.waitForSelector(`${rowOf('Rebase fixture')}[data-status="review"]`);
    check('All shims says the rule needs review', ((await all.textContent(rowOf('Rebase fixture'))) ?? '').includes('1 rule needs review'));
    await all.close();
    const popup = await settingsOf(ctx, extId, `shim/${encodeURIComponent(shimId)}`);
    await popup.waitForSelector('#version-1');
    const text = (await popup.textContent('main')) ?? '';
    check('the shim\'s page shows its intent', ((await popup.textContent('#shim-intent')) ?? '').includes('Keep the buy button easy to find.'));
    check('the shim\'s page shows "needs review" with the rule and the version', text.includes('1 rule needs review') && text.includes('gone') && text.includes('Version 3 · current'), text.slice(0, 300));

    const entries = await popup.$$eval('[id^="version-"]', (rows) => rows.map((r) => r.textContent ?? ''));
    check('history lists every version, newest first: the install and both rebases', entries.length === 3 && entries[0]?.startsWith('Version 3 · current') === true && entries[1]?.includes('Re-found after a site change') === true && entries[2]?.includes('Installed') === true, entries);
    const buttons = await popup.$$eval('[id^="version-"]', (rows) => rows.map((r) => r.querySelector('button') !== null));
    check('the current version is marked and has no restore button; the earlier ones do', JSON.stringify(buttons) === '[false,true,true]', { entries, buttons });
    const restoreV1 = await popup.$('#version-1 button:has-text("Restore")');
    check('a restore button for an earlier version', restoreV1 !== null);
    if (restoreV1) await restoreV1.click();
    const restored = await settle(exported, (f) => (f.spec.version ?? 1) === 4, 10000);
    check('restoring v1 is a forward change: version 4 with v1\'s anchors', (restored.spec.version ?? 1) === 4 && restored.spec.rules.find((r) => r.id === 'promote')?.anchor.primary.value === 'button.buy-v1', { version: restored.spec.version });
    check('and with the fingerprints captured on v1 (its snapshot was refreshed as it stood)', restored.spec.rules.filter((r) => r.anchor.witness).length >= 4, restored.spec.rules.map((r) => `${r.id}:${r.anchor.witness ? 'w' : '-'}`));
    const afterRestore = await summaryOf();
    check('and clears the review', afterRestore.review.length === 0 && afterRestore.version === 4, afterRestore);
    // Restoring the current version (asked for directly: the popup offers
    // no button for it) takes the spec as it stands, its amendments and all.
    const p5 = await popupPage();
    await p5.evaluate(() => chrome.runtime.sendMessage({ type: 'shims.list' }).then((list: { shims: { id: string; name: string; version: number }[] }) => {
      const shim = list.shims.find((s) => s.name === 'Rebase fixture');
      return shim ? chrome.runtime.sendMessage({ type: 'shims.restore', id: shim.id, version: shim.version }) : null;
    }));
    await p5.close();
    const again = await settle(exported, (f) => (f.spec.version ?? 1) === 5, 10000);
    check('restoring the current version is version 5 with the fingerprints the current one carried', (again.spec.version ?? 1) === 5 && again.spec.rules.filter((r) => r.anchor.witness).length >= 4, { version: again.spec.version, witnesses: again.spec.rules.filter((r) => r.anchor.witness).length });
    await popup.close();
    await page.close();
    setDeploy(1);
    await uninstall('Rebase fixture');
  }

  console.log('match.paths, judged on the URL each document committed at:');
  {
    await installAll(scoped);
    const page = await ctx.newPage();
    const display = (): Promise<string> => page.evaluate(() => getComputedStyle(document.getElementById('scoped') as Element).display);
    const until = async (want: string): Promise<string> => {
      const deadline = Date.now() + 8000;
      let d = await display();
      while (Date.now() < deadline && d !== want) { await sleep(150); d = await display(); }
      return d;
    };
    // A page the paths leave out: a moment for a shim that should not boot to boot anyway.
    const stays = async (): Promise<string> => { await sleep(1500); return display(); };
    await page.goto(`${origin}/paths/in/a`);
    check('a page the paths cover runs the shim', (await until('none')) === 'none');
    await page.goto(`${origin}/paths/out`);
    check('a page they leave out does not', (await stays()) !== 'none');
    await page.evaluate(() => history.pushState(null, '', '/paths/in/b'));
    check('pushState onto a covered path does not start it', (await stays()) !== 'none');
    await page.goto(`${origin}/paths/in/a?replace`);
    check('a covered page that replaces its URL as it loads keeps the shim', (await until('none')) === 'none', page.url());
    // The page leaves the covered path in-page, then a live install makes its
    // runtime ask for its shims again, from the new URL: the answer is still
    // the committed URL's.
    await page.goto(`${origin}/paths/in/a`);
    await until('none');
    await page.evaluate(() => history.pushState(null, '', '/paths/out'));
    await installAll(tint);
    const color = async (): Promise<string> => page.evaluate(() => getComputedStyle(document.getElementById('scoped') as Element).color);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (await color()) !== 'rgb(0, 0, 255)') await sleep(150);
    check('the runtime asked again (the live install applied)', (await color()) === 'rgb(0, 0, 255)');
    check('and the page-limited shim kept running after the URL left its paths', (await display()) === 'none');
    await page.close();
  }

  console.log('a refusal:');
  {
    const { page, state, heading, problems } = await install(scripted);
    check('a script rule is held back in declarative mode: user scripts would run it', state === 'blocked', heading);
    check('naming the rule and user scripts', problems.some((t) => t.includes('"script"')) && problems.some((t) => t.includes('user scripts')), problems);
    check('and it can\'t be added from there', (await page.$('#add-commit')) === null);
    await page.close();
  }

  check('no page errors in the extension', errors.length === 0, errors);
  await ctx.close();
  closeServer();
  fs.rmSync(work, { recursive: true, force: true });

  console.log('');
  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
  console.log(`all extension smoke checks passed (${passes})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
