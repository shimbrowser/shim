// The vault as it ships (on), end to end in the built extension in a real
// Chromium with user scripts allowed. The service a secret goes to is NOT
// in the manifest: its access comes only from approving.
//
//   - the Add a shim review lists each placed secret (service, header or
//     parameter, format; the query one with the logs and report-collector
//     disclosure); adding asks Chrome for the shim's own sites only and
//     approves no key, and with keys goes straight to the shim's page;
//   - there, Save stores a key and asks Chrome for nothing; Approve, a click
//     of its own, asks for the key's service and approves it; Clear drops one
//     value and leaves the other; after a
//     revoke, Approve asks the same way; a denied prompt leaves it
//     unapproved, and a direct approval without the access is refused;
//   - the handler reads presence only; the header and the query secret reach
//     the service placed exactly, and the page never holds a value;
//   - another shim's plain fetch to the service is not refused as held: it
//     reads an answer that allows cross-origin reads, an answer that does not
//     is refused unread, a request CORS would preflight is refused;
//   - locked refuses; a session on the tab advertises declared secrets,
//     previews read the secret as unset and refuse `secrets`, and the
//     installed shim's use is suspended;
//   - revoking the last approval gives the service's access back; removing
//     the shim gives back the access its grants owned; the user withdrawing
//     it on chrome://extensions drops the grant.
//
// Chrome's permission prompt cannot be clicked here. The first yes is given
// on chrome://extensions (developerPrivate, as the user would), so the real
// request on the shim's page answers without a prompt; Chrome then
// answers a request for access the extension itself gave back without one
// too, so the later real clicks run as they would. A denial is the page's
// request answered no (stubbed). Once the user has withdrawn access on
// chrome://extensions a request shows a real prompt, so that comes last.
//
//   npx playwright install chromium   (full Chromium: extensions need it)
//   node out/packages/extension/test/extension-vault-enable-harness.js

import fs from 'fs';
import path from 'path';
import https from 'https';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import type { AddressInfo } from 'net';
import type { BrowserContext, Page } from 'playwright';
import type { PreviewRule } from '@shimbrowser/core/page-host';
import { workDir, extensionCopy, fixtureServer, shimWriter, css, launch, workerOf, installer, configureExtension, readReview, settle, sleep } from './smoke-helpers';
import { proxyHost } from './host-proxy';

let failures = 0;
let passes = 0;
function check(label: string, cond: boolean, detail?: unknown): void {
  if (cond) { passes++; console.log(`  ✓ ${label}`); return; }
  failures++;
  console.error(`  ✗ ${label}${detail !== undefined ? ' — ' + JSON.stringify(detail) : ''}`);
}

const API_HOST = 'api.vault-enable.test';
const ACCESS = `https://${API_HOST}/*`;
const PASS = 'morvi-tasel-ondur-kifap-ralen';
const SECRET = 'sk-live-ENABLE-1234567890';
const MAPS = 'maps-ENABLE-0987654321';

interface Seen { method: string; url: string; auth: string | undefined }

/** An HTTPS service: /echo echoes, /public allows cross-origin reads, /private does not. */
async function apiServer(work: string): Promise<{ port: number; spki: string; seen: Seen[]; close(): void }> {
  const key = path.join(work, 'api-key.pem');
  const cert = path.join(work, 'api-cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2',
    '-subj', `/CN=${API_HOST}`, '-addext', `subjectAltName=DNS:${API_HOST}`], { stdio: 'ignore' });
  const pem = fs.readFileSync(cert);
  const spki = crypto.createHash('sha256').update(new crypto.X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const seen: Seen[] = [];
  const s = https.createServer({ key: fs.readFileSync(key), cert: pem }, (req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization });
    const p = new URL(req.url ?? '/', 'https://x').pathname;
    if (p === '/public') {
      res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*', 'x-hidden': 'h' });
      res.end('public answer');
      return;
    }
    if (p === '/private') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('private answer');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`got ${req.url ?? ''}`);
  });
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
  return { port: (s.address() as AddressInfo).port, spki, seen, close: () => s.close() };
}

function vaultHandler(origin: string): string {
  return `module.exports = async function vault({ anchor, api }) {
  const box = document.createElement('div');
  box.className = 'vx';
  box.dataset.set = String(await api.settings.get('apiKey'));
  const run = async (name, opts) => {
    const r = await api.fetch(${JSON.stringify(origin)} + '/echo?x=1', opts);
    box.dataset[name] = JSON.stringify(r.ok ? { ok: true, text: r.text, url: r.url } : { ok: false, error: r.error });
  };
  for (const [cls, name, key] of [['vx-h', 'header', 'apiKey'], ['vx-q', 'query', 'mapsKey']]) {
    const b = document.createElement('button');
    b.className = cls;
    b.addEventListener('click', () => { box.dataset[name] = ''; void run(name, { secrets: [key] }); });
    box.appendChild(b);
  }
  anchor.appendChild(box);
  return box;
};`;
}

function otherHandler(origin: string): string {
  return `module.exports = async function other({ anchor, api }) {
  const box = document.createElement('div');
  box.className = 'ox';
  const run = async (name, url, opts) => {
    const r = await api.fetch(url, opts);
    box.dataset[name] = JSON.stringify(r.ok ? { ok: true, text: r.text, headers: r.headers } : { ok: false, error: r.error });
  };
  const jobs = {
    pub: () => run('pub', ${JSON.stringify(origin)} + '/public'),
    priv: () => run('priv', ${JSON.stringify(origin)} + '/private'),
    post: () => run('post', ${JSON.stringify(origin)} + '/public', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
  };
  for (const [name, job] of Object.entries(jobs)) {
    const b = document.createElement('button');
    b.className = 'ox-' + name;
    b.addEventListener('click', () => { box.dataset[name] = ''; void job(); });
    box.appendChild(b);
  }
  anchor.appendChild(box);
  return box;
};`;
}

interface Result { ok: boolean; text?: string; url?: string; error?: string; headers?: Record<string, string> }

async function main(): Promise<void> {
  console.log('\n=== extension vault enable harness ===\n');
  const work = workDir('shim-extension-vault-enable-');
  const api = await apiServer(work);
  const ORIGIN = `https://${API_HOST}:${api.port}`;
  const ext = extensionCopy(work, ['*://127.0.0.1/*']);
  const { origin, close: closeServer } = await fixtureServer();
  const write = shimWriter(work);
  const vaultFile = write('vx', 'Vault service', [
    { id: 'svc', anchor: css('#cfg'), mutations: [{ kind: 'script', handler: 'vault' }] },
  ], {
    settings: [
      { key: 'apiKey', type: 'secret', label: 'Service key', use: { origin: ORIGIN, header: 'Authorization', format: 'Bearer {}' } },
      { key: 'mapsKey', type: 'secret', label: 'Maps key', use: { origin: ORIGIN, query: 'key', format: '{}' } },
    ],
  }, { vault: vaultHandler(ORIGIN) });
  const otherFile = write('ox', 'Other shim', [
    { id: 'o', anchor: css('#cfg'), mutations: [{ kind: 'script', handler: 'other' }] },
  ], {}, { other: otherHandler(ORIGIN) });

  const profile = path.join(work, 'profile');
  const extra = { hosts: [API_HOST], args: [`--ignore-certificate-errors-spki-list=${api.spki}`] };
  let ctx: BrowserContext = await launch(ext, profile, extra);
  let { worker, extId } = await workerOf(ctx);
  check('allowing user scripts answers ok', (await configureExtension(ctx, extId, { userScriptsAccess: true })) === 'ok');
  await ctx.close();
  ctx = await launch(ext, profile, extra);
  ({ worker, extId } = await workerOf(ctx));

  const hosts = <T>(fn: string, ...args: unknown[]): Promise<T> => worker.evaluate(([f, a]) => {
    const h = (globalThis as unknown as { shimPageHosts: Record<string, (...x: unknown[]) => unknown> }).shimPageHosts;
    return h[f as string]?.(...(a as unknown[])) as Promise<unknown>;
  }, [fn, args] as const) as Promise<T>;
  const ask = async <T>(msg: unknown, page = 'settings.html'): Promise<T> => {
    const p = await ctx.newPage();
    try {
      await p.goto(`chrome-extension://${extId}/${page}`);
      return await p.evaluate((m) => chrome.runtime.sendMessage(m), msg) as T;
    } finally { await p.close(); }
  };
  const held = (): Promise<boolean> => worker.evaluate((o) => chrome.permissions.contains({ origins: [o] }), ACCESS);
  /** The chrome://extensions site-access controls (developerPrivate), as the user would use them. */
  const siteAccess = async (op: 'add' | 'remove'): Promise<string> => {
    const p = await ctx.newPage();
    try {
      await p.goto(`chrome://extensions/?id=${extId}`);
      return await p.evaluate(([id, host, which]) => new Promise<string>((resolve) => {
        type Dev = Record<'addHostPermission' | 'removeHostPermission', (id: string, host: string, cb: () => void) => void>;
        const c = (globalThis as { chrome?: { developerPrivate?: Dev; runtime?: { lastError?: { message: string } } } }).chrome;
        if (!c?.developerPrivate) { resolve('no developerPrivate'); return; }
        c.developerPrivate[which === 'add' ? 'addHostPermission' : 'removeHostPermission'](id, host, () => resolve(c.runtime?.lastError ? `err: ${c.runtime.lastError.message}` : 'ok'));
      }), [extId, ACCESS, op] as const);
    } finally { await p.close(); }
  };
  /** Records each chrome.permissions.request on a page, answering `answer` (or Chrome's real answer when null). */
  const recordRequests = async (p: Page, answer: boolean | null): Promise<void> => {
    await p.addInitScript((a) => {
      const w = window as unknown as { __asked: unknown[] };
      w.__asked = [];
      const real = chrome.permissions.request.bind(chrome.permissions);
      chrome.permissions.request = ((perms: chrome.permissions.Permissions) => {
        w.__asked.push(perms);
        return a === null ? real(perms) : Promise.resolve(a);
      }) as typeof chrome.permissions.request;
    }, answer);
  };
  const asked = (p: Page): Promise<Array<{ origins?: string[] }>> => p.evaluate(() => (window as unknown as { __asked: Array<{ origins?: string[] }> }).__asked);

  check('the service is not held before anything is approved', !(await held()));
  check('the build advertises the vault on', (await ask<{ vault?: boolean }>({ type: 'mode' }, 'popup.html')).vault === true);

  console.log('the install review:');
  let ID = '';
  {
    // Standing in for the user's yes to Chrome's prompt: the service granted
    // on chrome://extensions, so the real requests on the shim's page answer
    // without one.
    check('granting the service on chrome://extensions answers ok', (await siteAccess('add')) === 'ok');
    const page = await ctx.newPage();
    await recordRequests(page, null);
    await page.goto(`chrome-extension://${extId}/settings.html#add`);
    await page.setInputFiles('#add-file', vaultFile);
    const review = await readReview(page);
    const text = (await page.textContent('#add-review')) ?? '';
    const apiHost = new URL(ORIGIN).host;
    check('it lists the header secret: service, header and format', text.includes(`Added to requests to ${apiHost}, in the Authorization header as “Bearer …”`), text);
    check('it lists the query secret with the logs and report-collector disclosure', text.includes('in the web address as key=…') && text.includes('logs') && text.includes('error-report collector'), text);
    check('each key row names its service', review.facts.filter((f) => f === `Sends a key to ${apiHost}`).length === 2, review.facts);
    check('and gives the shim\'s own label as its words', text.includes('The shim calls it “Service key”') && text.includes('The shim calls it “Maps key”'), text);
    check('setting the keys up right after adding is on by default', (await page.getAttribute('#add-setup-key', 'data-state')) === 'checked');
    await page.click('#add-commit');
    await page.waitForSelector('[id^="secret-"]', { timeout: 15000 });
    check('with keys and set-up on, adding goes straight to the shim\'s page', page.url().includes('settings.html#shim/'), page.url());
    const req = await asked(page);
    check('one request, in the add click, for the shim\'s own sites only', req.length === 1 && JSON.stringify(req[0]?.origins) === JSON.stringify(['*://127.0.0.1/*']), req);
    await page.close();
    const shims = (await ask<{ shims: Array<{ id: string; name: string }> }>({ type: 'shims.list' }, 'popup.html')).shims;
    ID = shims.find((s) => s.name === 'Vault service')?.id ?? '';
    const grants = (await ask<{ grants: Array<{ key: string; state: string; access: string }> }>({ type: 'grants.list', id: ID })).grants;
    check('adding approves no key', grants.every((g) => g.state === 'none'), grants);
    check('each grant names the access it owns', grants.every((g) => g.access === ACCESS), grants);
  }
  const { installAll } = installer(ctx, extId);
  await installAll(otherFile);

  console.log('setup and enter (the settings page):');
  const shimUrl = `chrome-extension://${extId}/settings.html#shim/${encodeURIComponent(ID)}`;
  const settings = await ctx.newPage();
  await recordRequests(settings, null);
  await settings.goto(`chrome-extension://${extId}/settings.html#vault`);
  await settings.click('#vault-setup-start');
  await settings.fill('#vault-new-pass', PASS);
  await settings.fill('#vault-new-pass-again', PASS);
  await settings.click('#vault-create');
  await settings.waitForSelector('#vault-lock');
  type Grants = { grants: Array<{ key: string; state: string; isSet: boolean; review: string }> };
  const grantOf = async (key: string) => (await ask<Grants>({ type: 'grants.list', id: ID })).grants.find((g) => g.key === key);
  await settings.goto(shimUrl);
  await settings.reload();
  const enter = async (key: string, value: string): Promise<void> => {
    await settings.click(`#secret-${key} button:has-text("Set up")`);
    await settings.fill(`#secret-${key}-value`, value);
    await settings.click(`#secret-${key} button[type=submit]`);
    await settle(() => grantOf(key), (g) => g?.isSet === true);
    if ((await grantOf(key))?.state !== 'granted') {
      await settings.waitForSelector(`#secret-${key} button:has-text("Approve")`);
      await settings.click(`#secret-${key} button:has-text("Approve")`);
    }
    await settings.waitForSelector(`#secret-${key} :text("Saved · approved")`);
  };
  {
    await settings.click('#secret-apiKey button:has-text("Set up")');
    await settings.fill('#secret-apiKey-value', SECRET);
    await settings.click('#secret-apiKey button[type=submit]');
    await settle(() => grantOf('apiKey'), (g) => g?.isSet === true);
    await settings.waitForSelector('#secret-apiKey button:has-text("Approve")');
    check('Save alone stores the key and asks Chrome for nothing', (await asked(settings)).length === 0 && (await grantOf('apiKey'))?.state === 'none', await asked(settings));
    await settings.click('#secret-apiKey button:has-text("Approve")');
    await settings.waitForSelector('#secret-apiKey :text("Saved · approved")');
  }
  await enter('mapsKey', MAPS);
  check('both values are saved', (await grantOf('apiKey'))?.isSet === true && (await grantOf('mapsKey'))?.isSet === true);
  check('and both approved where they were entered', (await grantOf('apiKey'))?.state === 'granted' && (await grantOf('mapsKey'))?.state === 'granted');
  const saveReqs = await asked(settings);
  check('each Approve asked Chrome for exactly the service', saveReqs.length === 2 && saveReqs.every((r) => JSON.stringify(r.origins) === JSON.stringify([ACCESS])), saveReqs);
  // Clear drops one value and leaves the other.
  await settings.click('#secret-mapsKey button:has-text("Clear")');
  await settle(() => grantOf('mapsKey'), (g) => g?.isSet === false);
  check('Clear on one key drops its value', (await grantOf('mapsKey'))?.isSet === false);
  check('and leaves the other key\'s value set', (await grantOf('apiKey'))?.isSet === true);
  await settings.waitForSelector('#secret-mapsKey button:has-text("Set up")');
  await enter('mapsKey', MAPS);
  check('a cleared key can be entered again', (await grantOf('mapsKey'))?.isSet === true);

  console.log('the shims use it:');
  const page = await ctx.newPage();
  await page.goto(`${origin}/settings-fixture`);
  await page.locator('.vx').waitFor({ timeout: 10000 });
  await page.locator('.ox').waitFor({ timeout: 10000 });
  const vx = async (cls: string, attr: string): Promise<Result> => {
    await page.locator(`.vx .${cls}`).click();
    const raw = await settle(() => page.locator('.vx').getAttribute(`data-${attr}`), (v) => typeof v === 'string' && v !== '', 10000);
    return JSON.parse(raw || '{"ok":false,"error":"no answer"}') as Result;
  };
  const ox = async (name: string): Promise<Result> => {
    await page.locator(`.ox .ox-${name}`).click();
    const raw = await settle(() => page.locator('.ox').getAttribute(`data-${name}`), (v) => typeof v === 'string' && v !== '', 10000);
    return JSON.parse(raw || '{"ok":false,"error":"no answer"}') as Result;
  };
  check('the handler reads presence only', (await page.locator('.vx').getAttribute('data-set')) === 'true');
  {
    const r = await vx('vx-h', 'header');
    const last = api.seen.at(-1);
    check('the header secret reaches the service, placed exactly', r.ok === true && last?.auth === `Bearer ${SECRET}` && last.url === '/echo?x=1', { r, last });
    const q = await vx('vx-q', 'query');
    const lastQ = api.seen.at(-1);
    check('the query secret reaches the service as the declared parameter', q.ok === true && lastQ?.url === `/echo?x=1&key=${MAPS}` && lastQ.auth === undefined, { q, lastQ });
    check('the handler is answered the public url, never the key', q.url === `${ORIGIN}/echo?x=1` && !(q.text ?? '').includes(MAPS), q);
    check('nothing in the page holds a value', !(await page.content()).includes(SECRET) && !(await page.content()).includes(MAPS));
  }

  console.log('another shim\'s plain fetch to the service:');
  {
    const pub = await ox('pub');
    check('is not refused as held for another shim: an answer that allows cross-origin reads is read', pub.ok === true && pub.text === 'public answer', pub);
    check('with only the headers CORS exposes', pub.headers?.['x-hidden'] === undefined && pub.headers?.['content-type'] === 'text/plain', pub.headers);
    const before = api.seen.length;
    const priv = await ox('priv');
    check('an answer that does not allow cross-origin reads is refused unread', priv.ok === false && (priv.error ?? '').includes('cross-origin') && !JSON.stringify(priv).includes('private answer'), priv);
    check('(the request itself went out, as under CORS)', api.seen.length === before + 1);
    const n = api.seen.length;
    const post = await ox('post');
    check('a request CORS would preflight is refused before it is sent', post.ok === false && (post.error ?? '').includes('simple requests') && api.seen.length === n, post);
    check('no plain fetch carried a secret', api.seen.filter((s) => s.url.startsWith('/public') || s.url.startsWith('/private')).every((s) => s.auth === undefined && !s.url.includes(MAPS)));
  }

  console.log('locked:');
  {
    await ask({ type: 'vault.lock' }, 'popup.html');
    const r = await vx('vx-h', 'header');
    check('locking refuses', r.ok === false && (r.error ?? '').includes('locked'), r);
    await ask({ type: 'vault.unlock', passphrase: PASS }, 'popup.html');
    check('unlocking sends again', (await vx('vx-h', 'header')).ok === true);
  }

  console.log('a session on the tab:');
  const tabOf = async (p: Page): Promise<number> => worker.evaluate((u) => chrome.tabs.query({}).then((t) => t.filter((x) => x.url === u).map((x) => x.id).at(-1) ?? -1), p.url());
  {
    const tabId = await tabOf(page);
    const hostId = await hosts<string>('open', tabId);
    const caps = await hosts<{ secretSettings?: string }>('call', hostId, 'capabilities', []);
    check('the session advertises declared secrets', caps.secretSettings === 'declared', caps);
    const host = proxyHost(worker, hostId);
    const preview: PreviewRule = {
      patchId: ID, ruleKey: 'preview:vx:p',
      rule: {
        id: 'p', anchor: css('#cfg'), mutations: [{ kind: 'script', handler: 'p' }],
        handlers: {
          p: `async function p({ anchor, api }) {
  const e = document.createElement('i');
  e.className = 'vx-preview';
  anchor.appendChild(e);
  e.dataset.set = String(await api.settings.get('apiKey'));
  const r = await api.fetch(${JSON.stringify(ORIGIN)} + '/echo?p=1', { secrets: ['apiKey'] });
  e.dataset.fetch = JSON.stringify(r.ok ? { ok: true } : { ok: false, error: r.error });
  return e;
}`,
        },
      },
    };
    const seenBefore = api.seen.length;
    host.applyPreview(preview);
    const fetched = await settle(() => page.locator('.vx-preview').getAttribute('data-fetch').catch(() => null), (v) => typeof v === 'string' && v !== '', 10000);
    check('a preview reads the secret as unset', (await page.locator('.vx-preview').getAttribute('data-set')) !== 'true');
    check('and a preview\'s fetch naming secrets is refused, nothing sent', (fetched ?? '').includes('secrets-not-available-in-session') && api.seen.length === seenBefore, fetched);
    host.removePreview('preview:vx:p');
    await settle(() => page.locator('.vx').count(), (n) => n === 1);
    const r = await vx('vx-h', 'header');
    check('while the session holds the tab, the installed shim\'s secret is refused', r.ok === false && r.error === 'secrets-not-available-in-session', r);
    await host.stop();
    await hosts('close', hostId);
    await page.reload();
    await page.locator('.vx').waitFor();
    check('a fresh load after the session sends again', (await vx('vx-h', 'header')).ok === true);
  }

  console.log('revoke, deny, withdraw, remove:');
  {
    await settings.reload();
    await settings.click('#secret-apiKey button:has-text("Revoke")');
    await settle(() => grantOf('apiKey'), (g) => g?.state === 'none');
    check('revoking one approval keeps the access the other still needs', await held());
    await settings.click('#secret-mapsKey button:has-text("Revoke")');
    await settle(() => grantOf('mapsKey'), (g) => g?.state === 'none');
    check('revoking the last approval gives the service\'s access back', !(await settle(held, (v) => v === false)));
    // The revoke re-registers the vault shim (a new token): let it settle before the load.
    await sleep(1500);
    await page.reload();
    await page.locator('.ox').waitFor();
    check('the other shim still reads the public answer (Chrome\'s own CORS now)', (await ox('pub')).ok === true);

    const denied = await ctx.newPage();
    await recordRequests(denied, false);
    await denied.goto(shimUrl);
    await denied.click('#secret-apiKey button:has-text("Approve")');
    await denied.waitForSelector('#secret-apiKey [role=alert]');
    check('a denied prompt says so', ((await denied.textContent('#secret-apiKey [role=alert]')) ?? '').includes('didn’t allow access'), await denied.textContent('#secret-apiKey [role=alert]'));
    check('and leaves the secret unapproved', (await grantOf('apiKey'))?.state === 'none');
    await denied.close();
    const review = (await grantOf('apiKey'))?.review ?? '';
    const direct = await ask<{ ok: boolean; error?: string }>({ type: 'grants.approve', id: ID, key: 'apiKey', review });
    check('an approval without the access is refused by the worker', direct.ok === false && (direct.error ?? '').includes('not granted'), direct);

    // Chrome's own prompt (answered by the automation profile) on a real click.
    const approveByClick = async (): Promise<Array<{ origins?: string[] }>> => {
      const p = await ctx.newPage();
      await recordRequests(p, null);
      await p.goto(shimUrl);
      await p.click('#secret-apiKey button:has-text("Approve")');
      await settle(() => grantOf('apiKey'), (g) => g?.state === 'granted');
      const req = await asked(p);
      await p.close();
      return req;
    };
    const req = await approveByClick();
    check('approving by a click asks Chrome again and, granted, approves', (await grantOf('apiKey'))?.state === 'granted' && await held(), req);
    check('the click asked Chrome for exactly the service', req.length === 1 && JSON.stringify(req[0]?.origins) === JSON.stringify([ACCESS]), req);
    const removed = await ask<{ ok: boolean }>({ type: 'shims.uninstall', id: ID }, 'popup.html');
    check('removing the shim', removed.ok === true);
    check('gives back the access its grants owned', !(await settle(held, (v) => v === false)));
    check('the other shim\'s own sites stay held', await worker.evaluate(() => chrome.permissions.contains({ origins: ['*://127.0.0.1/*'] })));

    // Installed again, approved where its key is entered: then the user takes the access away.
    await installAll(vaultFile);
    const ID2 = (await ask<{ shims: Array<{ id: string; name: string }> }>({ type: 'shims.list' }, 'popup.html')).shims.find((x) => x.name === 'Vault service')?.id ?? '';
    const grant2 = async () => (await ask<Grants>({ type: 'grants.list', id: ID2 })).grants.find((g) => g.key === 'apiKey');
    check('installed again, nothing approved yet', (await grant2())?.state === 'none');
    const again = await ctx.newPage();
    await again.goto(`chrome-extension://${extId}/settings.html#shim/${encodeURIComponent(ID2)}`);
    await again.click('#secret-apiKey button:has-text("Set up")');
    await again.fill('#secret-apiKey-value', SECRET);
    await again.click('#secret-apiKey button:has-text("Save")');
    await again.click('#secret-apiKey button:has-text("Approve")');
    await settle(grant2, (g) => g?.state === 'granted');
    await again.close();
    check('approved where it was entered', (await grant2())?.state === 'granted' && await held());
    check('the user withdrawing the access on chrome://extensions answers ok', (await siteAccess('remove')) === 'ok');
    check('drops the grant', (await settle(grant2, (g) => g?.state === 'none'))?.state === 'none');
    await sleep(1500);
    await page.reload();
    await page.locator('.vx').waitFor();
    const r = await vx('vx-h', 'header');
    check('and the shim\'s keyed request is refused', r.ok === false && (r.error ?? '').includes('approve'), r);
  }

  await ctx.close();
  api.close();
  closeServer();
  fs.rmSync(work, { recursive: true, force: true });
  console.log('');
  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
  console.log(`all extension vault enable checks passed (${passes})`);
}

main().catch((err: unknown) => { console.error(err); process.exit(1); });
