// The service worker: owns the store, registers one script per enabled shim
// for exactly its hosts, and answers the page runtime, the popup and the
// settings page. It holds no key and runs no model; a session host and the
// bridge arrive in later phases.
//
// Two modes (capabilities.ts). Full mode, while the user allows user
// scripts: the engine and the runtime are user scripts in the user-script
// world, whose CSP permits the handler compile, and rules with handlers
// run. Declarative mode otherwise: content scripts in the isolated world,
// declarative rules only. The mode is measured by a call on the API (the
// toggle fires no event and reloads nothing: under a running extension the
// API object stays and its calls start throwing), so the worker measures
// again on every navigation and every message, and when the answer has
// changed it syncs the registrations to the new mode and refreshes the
// open pages. Every shim is preflighted against the mode in force: one that
// no longer fits stops, stays installed, and the popup says why.
//
// Registration is serialized: onInstalled, onStartup and the worker's own
// boot can all fire together, and two concurrent registrations of one id
// race ("Duplicate script ID"), so every sync queues behind the last.

import { hostMatches } from '@shimbrowser/core/host-match';
import { preflightSpec } from '@shimbrowser/core/capability-preflight';
import type { PageHostCapabilities } from '@shimbrowser/core/page-host';
import { openShimStore, type ShimStore, type InstalledShim } from './store';
import {
  registrationsFor, userScriptRegistrationsFor, shimIdFor, patternsFor, RUNTIME_FILES,
  USER_SCRIPT_WORLD_CSP,
} from './registration';
import { capabilitiesFor, detectMode, sessionCapabilities, VAULT_ENABLED, type ExtensionMode } from './capabilities';
import { arbitrate, createModeHold, type RuntimeWorld as ArbitratedWorld } from './arbitrate';
import { baselineForPath, pagePathKey } from '@shimbrowser/core/deploy-id';
import {
  rebasedSpec, refreshedSpec, capturedSpec, rememberPath, escalationAllowed, quarantineFrom, emptyRuleState, eventFormMatches, ruleForms,
  type RuntimeEventPayload,
} from './rebase';
import { mintShimId } from './install';
import { matchPatternsForHosts } from './match-patterns';
import { senderContext, allowedFrom, VAULT_MESSAGES, type SenderContext } from './sender';
import {
  isToWorker, isFromRuntime, splitAuth, vaultMessageProblem, RUNTIME_PORT, STALE_TOKEN, type ToWorker, type ToRuntime, type FromRuntime, type WorkerAnswer, type BundledShim,
  type ShimSummary, type RemovingShim, type ReviewItem, type VaultView, type SessionView, REMOVE_UNDO_MS,
} from './messages';
import { declaresSecret, VAULT_SCRIPT_PREFIX, type VaultCandidate, type VaultUserScriptRegistration } from './vault';
import { reconcileVault, principalForToken, emptyVaultState, VAULT_STATE_KEY, type VaultState } from './vault-sync';
import { SHIM_FILE_FORMAT } from '@shimbrowser/core/shim-folder';
import { openPageHost, type ExtensionPageHost, type SessionStorage, type SessionStorageScope, type SessionHandlerApi, type NudgeOutcome } from './page-host';
import { createSessions, committedDownNote, type ExtensionSessionTarget, type SyncOutcome, type PageScope } from './sessions';
import { settingsPageFields, valueForHandler, settingsTransport, checkSettingValue, settingsKey, settingsFields, setupNeed, type SecretPresence } from './settings';
import { VaultKeeper, LOCK_AFTER_KEY, VAULT_SESSION_KEY, type SecretRow } from './vault-keeper';
import { openVaultStore, type VaultStore } from './vault-store';
import { CredentialLeases, LEASE_KEY } from './credential-lease';
import { pathsCover, hasPaths, urlPartsOf, syncVerdict } from './path-scope';
import type { UrlParts } from '@shimbrowser/core/path-match';
import { runCredentialFetch, CredentialBudget, SECRETS_NOT_AVAILABLE_IN_SESSION, type CredentialFetchDeps } from './credential-fetch';
import { placedFields, placedUse, grantViews, grantState, checkApproval, rebindDigest, manifestDigest, type GrantRow } from './credential-grants';
import { accessReplaced, accessToRelease, grantAccessPattern, grantAccessPatterns, grantOnlyHost, grantOrigin } from './credential-access';
import { credentialUseBinding, describeCredentialUse, CREDENTIAL_MAX_VALUE_BYTES } from '@shimbrowser/core/credential-placement';
import { hasLoneSurrogate } from '@shimbrowser/core/settings-schema';
import { brokerFetch, fetchReach, corsOnlyReach, type FetchBrokerDeps } from './fetch';
import { createConsentGate, type ConsentAnswer, type PendingConsent } from './attach-consent';
import { routeControlRequest, type ControlDeps, type TabInfo, type AttachRequest } from './control';
import { BACKSTOP_MINUTES, createBridgePort, type PortLike } from './bridge-port';
import { createAttachWindow } from './attach-window';
import { heldTabInfo, heldTabs, tabInfoOf } from './held-tabs';
import type { PageRuntimeEvent, PageConsoleMessage, PreviewRule, ScreenshotOptions, LoadWaitOptions, PageInputCommand, PageWorld } from '@shimbrowser/core/page-host';

/**
 * Moves on every write that can change whether a secret may be sent: a
 * shim's spec, handlers or enabled state, a grant, a secret, the vault. The
 * credential broker reads before it awaits and compares synchronously right
 * before it dispatches (credential-fetch.ts).
 */
let credentialEpoch = 0;

/** `fn` with the epoch moved before it starts and again once it settles. */
function bracket<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    credentialEpoch++;
    try {
      return await fn(...args);
    } finally {
      credentialEpoch++;
    }
  };
}

/** The shim store with every write that changes a shim bracketed by an epoch move. */
function withEpoch(db: ShimStore): ShimStore {
  return {
    ...db,
    addShim: bracket(db.addShim.bind(db)),
    putShim: bracket(db.putShim.bind(db)),
    deleteShim: bracket(async (id: string) => {
      const gone = await db.deleteShim(id);
      // A shim's secrets and grants go with it (swept at boot if this fails).
      if (gone) await (await vaultStore()).deleteShim(id).catch(() => undefined);
      return gone;
    }),
    setEnabled: bracket(db.setEnabled.bind(db)),
    reorder: bracket(db.reorder.bind(db)),
    reviseSpec: bracket(db.reviseSpec.bind(db)),
    amendSpec: bracket(db.amendSpec.bind(db)),
  };
}

let storePromise: Promise<ShimStore> | null = null;
function store(): Promise<ShimStore> {
  storePromise ??= openShimStore().then(withEpoch);
  return storePromise;
}

/** The vault's own database (vault-store.ts), its writes bracketed by epoch moves like the shim store's. */
let vaultStorePromise: Promise<VaultStore> | null = null;
function vaultStore(): Promise<VaultStore> {
  vaultStorePromise ??= openVaultStore().then((v) => ({
    ...v,
    saveRecord: bracket(v.saveRecord.bind(v)),
    reset: bracket(v.reset.bind(v)),
    replace: bracket(v.replace.bind(v)),
    deleteShim: bracket(v.deleteShim.bind(v)),
    sweep: bracket(v.sweep.bind(v)),
    secrets: { ...v.secrets, put: bracket(v.secrets.put), delete: bracket(v.secrets.delete) },
    grants: { ...v.grants, put: bracket(v.grants.put), delete: bracket(v.grants.delete), rebind: bracket(v.grants.rebind) },
  }));
  return vaultStorePromise;
}

// --- vault shims ------------------------------------------------------------------
//
// A shim that declares a secret runs in a world of its own (vault.ts,
// vault-sync.ts), never in the default world beside other shims' handlers.
// Every message and port from a user-script world resolves to one principal
// at the door: the default world (no token), or one vault shim's current
// registration (its token). A vault shim's state answers only its own
// principal; an invalid token is refused, never read as the default world.

/**
 * Who sent a runtime message: the default world, or one vault shim's
 * current registration. The extension's own pages are the default principal
 * too; their messages are page messages, which no runtime may send.
 */
type Principal = { kind: 'default' } | { kind: 'vault'; shimId: string; generation: number };
const DEFAULT_PRINCIPAL: Principal = { kind: 'default' };

/** The vault registrations and tokens as last loaded or saved. */
let vaultState: VaultState | undefined;
/** True while vaultState is this worker's own write (a reconcile in flight here); false for one loaded from the store. */
let vaultOwnRun = false;
/** Shims given a world of their own for the harnesses (pageHosts.setVaultTestWorlds), with no secret declared. */
let vaultTestWorlds = new Set<string>();
const VAULT_TEST_KEY = 'vault.testWorlds';
/** The harnesses' switch for the vault in this worker (pageHosts.setVaultForTests); unset (null), the build's VAULT_ENABLED decides. */
let vaultForTests: boolean | null = null;
const VAULT_ON_TEST_KEY = 'vault.testOn';

/** Is the vault on: secret settings with `use` install, and the broker places them? */
function vaultOn(): boolean {
  return SHIM_EXTENSION_TEST_BUILD ? (vaultForTests ?? VAULT_ENABLED) : VAULT_ENABLED;
}

/** The capabilities of `mode` with the vault as it is in this worker. */
function caps(mode: ExtensionMode): PageHostCapabilities {
  return capabilitiesFor(mode, vaultOn());
}

function isVaultStateShape(v: unknown): v is VaultState {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Record<string, unknown>;
  const records = s.records as Record<string, unknown> | undefined;
  return (s.phase === 'idle' || s.phase === 'running')
    && typeof s.generations === 'object' && s.generations !== null
    && typeof records === 'object' && records !== null
    && Object.values(records).every((r) => {
      const rec = r as Record<string, unknown> | null;
      return rec !== null && typeof rec === 'object' && typeof rec.generation === 'number' && typeof rec.token === 'string' && Array.isArray(rec.matches);
    })
    && typeof s.refused === 'object' && s.refused !== null;
}

async function loadVault(): Promise<void> {
  const db = await store();
  const saved = await db.prefs.get(VAULT_STATE_KEY);
  // A record that does not read is accounting we cannot trust: treated as an
  // interrupted reconcile, so the next one revokes and re-registers everything.
  vaultState = saved === undefined ? undefined : isVaultStateShape(saved) ? saved : { ...emptyVaultState(), phase: 'running' };
  vaultOwnRun = false;
  if (SHIM_EXTENSION_TEST_BUILD) {
    const test = await db.prefs.get(VAULT_TEST_KEY);
    vaultTestWorlds = new Set(Array.isArray(test) ? test.filter((x): x is string => typeof x === 'string') : []);
    const testOn = await db.prefs.get(VAULT_ON_TEST_KEY);
    vaultForTests = typeof testOn === 'boolean' ? testOn : null;
  }
}
const vaultReady: Promise<void> = loadVault().catch((err: unknown) => {
  console.error('[shim] could not read the vault state', err);
  vaultState = { ...emptyVaultState(), phase: 'running' };
});

/** Does this shim run in a world of its own? Read before vaultReady settles, the test flag reads as unset. */
function isVaultShim(shim: InstalledShim): boolean {
  if (declaresSecret(shim.spec)) return true;
  return SHIM_EXTENSION_TEST_BUILD ? vaultTestWorlds.has(shim.id) : false;
}

/** The vault shim's current registration generation, if it has one. */
function vaultGeneration(shimId: string): number | null {
  const record = vaultState?.phase === 'idle' || vaultOwnRun ? vaultState?.records[shimId] : undefined;
  return record ? record.generation : null;
}

/** May `principal` act for `shim`? A vault shim answers only its current registration; every other shim only the default world. */
function mayActFor(shim: InstalledShim, principal: Principal): boolean {
  if (!isVaultShim(shim)) return principal.kind === 'default';
  return principal.kind === 'vault' && principal.shimId === shim.id && vaultGeneration(shim.id) === principal.generation;
}

/** The principal a runtime message proves: none (`null`) for a token that is not current, or one from anywhere but a user-script world. */
async function principalFor(world: RuntimeWorld, auth: unknown): Promise<Principal | null> {
  if (auth === undefined) return DEFAULT_PRINCIPAL;
  if (world !== 'user-script') return null;
  await vaultReady;
  const found = principalForToken(vaultState, auth, vaultOwnRun);
  return found ? { kind: 'vault', ...found } : null;
}

/** Rotation asked for since the last vault reconcile: every shim's, or these. */
let vaultRotation: 'all' | Set<string> = new Set();
function requestVaultRotation(ids: 'all' | readonly string[]): void {
  if (ids === 'all' || vaultRotation === 'all') vaultRotation = 'all';
  else for (const id of ids) vaultRotation.add(id);
}

// --- the vault, its secrets, grants and the session lease ----------------------------
//
// The vault (vault-keeper.ts) seals each secret value; the broker
// (credential-fetch.ts) places one on a request a shim's own world makes,
// for a current grant (credential-grants.ts), outside every session lease
// (credential-lease.ts), under the vault's current generation. Only the
// extension's settings page and popup may set up, unlock, enter a value or
// approve a grant (sender.ts VAULT_MESSAGES).

const VAULT_ALARM = 'vault-expiry';
const vault = new VaultKeeper({
  loadRecord: async () => (await vaultStore()).record(),
  saveRecord: async (record) => (await vaultStore()).saveRecord(record),
  resetAll: async (record) => (await vaultStore()).reset(record),
  replaceAll: async (record, rows) => (await vaultStore()).replace(record, rows),
  listRows: async () => (await vaultStore()).secrets.list(),
  getRow: async (shimId, key) => (await vaultStore()).secrets.get(shimId, key),
  putRow: async (row) => (await vaultStore()).secrets.put(row),
  deleteRow: async (shimId, key) => (await vaultStore()).secrets.delete(shimId, key),
  session: {
    get: async () => (await chrome.storage.session.get(VAULT_SESSION_KEY))[VAULT_SESSION_KEY],
    set: (value) => chrome.storage.session.set({ [VAULT_SESSION_KEY]: value }),
    remove: () => chrome.storage.session.remove(VAULT_SESSION_KEY),
  },
  lockAfterMs: async () => (await store()).prefs.get(LOCK_AFTER_KEY),
  setLockAfterMs: async (ms) => (await store()).prefs.set(LOCK_AFTER_KEY, ms),
  now: () => Date.now(),
  schedule: (at) => {
    // No time limit (locked only when Chrome quits): no alarm.
    if (at === null || !Number.isFinite(at)) void chrome.alarms.clear(VAULT_ALARM).catch(() => undefined);
    else void chrome.alarms.create(VAULT_ALARM, { when: Math.max(at, Date.now() + 1000) }).catch(() => undefined);
  },
});
// The unlocked key and the leases are for the extension's own contexts only
// (the default already; said here so no later change widens it).
void chrome.storage.session.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => undefined);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === VAULT_ALARM) void vault.expireIfDue();
});
// Every wake checks the deadline.
void vault.expireIfDue().catch(() => undefined);

const leases = new CredentialLeases({
  load: async () => (await chrome.storage.session.get(LEASE_KEY))[LEASE_KEY],
  save: (state) => chrome.storage.session.set({ [LEASE_KEY]: state }),
});
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) leases.committed(details.tabId, (details as { documentId?: string }).documentId);
});
chrome.tabs.onRemoved.addListener((tabId) => leases.closed(tabId));

/** The tab's top-frame document now, as Chrome names it. */
async function topDocumentId(tabId: number): Promise<string | undefined> {
  try {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }) as { documentId?: string } | null;
    return frame?.documentId;
  } catch {
    return undefined;
  }
}

const credentialBudget = new CredentialBudget();

/**
 * The secret fields of `shim` with a value stored for their declared
 * placement, each with its revision: presence only. Empty for a shim with no
 * placed secret (no read).
 */
async function secretPresenceFor(shim: InstalledShim): Promise<SecretPresence> {
  const fields = placedFields(shim.spec);
  const out = new Map<string, number>();
  if (!fields.length) return out;
  const rows = new Map((await (await vaultStore()).secrets.listForShim(shim.id)).map((r) => [r.key, r] as const));
  for (const f of fields) {
    const row = rows.get(f.key);
    if (row && row.placement === credentialUseBinding(f.use)) out.set(f.key, row.updatedAt);
  }
  return out;
}

const credentialDeps: CredentialFetchDeps = {
  async shim(shimId) {
    const shim = await (await store()).getShim(shimId);
    return shim && shim.enabled && isVaultShim(shim) && fitsMode(shim) ? shim : null;
  },
  // A grant whose site access the user withdrew is no grant (the onRemoved
  // sweep drops it; this covers the moment before it runs).
  grant: async (shimId, key) => {
    const row = await (await vaultStore()).grants.get(shimId, key);
    const pattern = row ? grantAccessPattern(row) : null;
    return row && pattern !== null && (await accessHeld(pattern)) ? row : undefined;
  },
  reveal: (shimId, key, placement) => vault.reveal(shimId, key, placement),
  vaultCurrent: (gen) => vault.isCurrent(gen),
  leaseReady: leases.ready,
  leaseAllows: (tabId, documentId) => leases.allows(tabId, documentId),
  epoch: () => credentialEpoch,
};

/** Does the extension hold `pattern` now? A throw answers no. */
async function accessHeld(pattern: string): Promise<boolean> {
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    return false;
  }
}

/**
 * Gives back the site access `patterns` stood for (a shim's sites, a
 * grant's origin) that no remaining shim's sites and no remaining grant
 * still need (credential-access.ts).
 */
async function releaseUnusedAccess(patterns: readonly string[]): Promise<boolean> {
  if (!patterns.length) return true;
  const release = accessToRelease(patterns, await (await store()).listShims(), await (await vaultStore()).grants.list());
  // One at a time, only what is held: one pattern the user already revoked
  // must not keep the others.
  let allGone = true;
  for (const pattern of release) {
    try {
      if (await accessHeld(pattern)) await chrome.permissions.remove({ origins: [pattern] });
    } catch {
      // Already gone, or Chrome refused: checked below.
    }
    // Gone only when Chrome says so: a check that fails counts as still held.
    try {
      if (await chrome.permissions.contains({ origins: [pattern] })) allGone = false;
    } catch {
      allGone = false;
    }
  }
  return allGone;
}

/**
 * Drops every grant whose site access the extension no longer holds (the
 * user withdrew it on chrome://extensions, or it never came back): a grant
 * is usable only with its access, and approving again asks for it again.
 * Run on every permission removal and at boot; fail closed.
 */
async function dropGrantsWithoutAccess(): Promise<void> {
  const vdb = await vaultStore();
  const changed = new Set<string>();
  for (const row of await vdb.grants.list()) {
    const pattern = grantAccessPattern(row);
    if (pattern !== null && (await accessHeld(pattern))) continue;
    if (await vdb.grants.delete(row.shimId, row.key)) changed.add(row.shimId);
  }
  if (changed.size) await afterGrantChange([...changed]);
}

/** A grant changed for these shims: their tokens rotate, so a document booted on the old one reloads. */
async function afterGrantChange(shimIds: readonly string[] | 'all'): Promise<void> {
  requestVaultRotation(shimIds);
  await syncRegistrations();
  const db = await store();
  const shims = (await db.listShims()).filter((s) => isVaultShim(s) && (shimIds === 'all' || shimIds.includes(s.id)));
  await refreshOpenTabs(shims.flatMap((s) => patternsFor(s)));
}

/** What unlocking enables: every current grant, for the unlock screen. */
async function currentGrants(): Promise<VaultView['grants']> {
  const db = await store();
  const vdb = await vaultStore();
  const out: VaultView['grants'] = [];
  for (const shim of await db.listShims()) {
    const fields = placedFields(shim.spec);
    if (!fields.length) continue;
    const digest = manifestDigest(shim.spec, shim.handlers);
    for (const f of fields) {
      if (grantState(await vdb.grants.get(shim.id, f.key), f.use, digest) !== 'granted') continue;
      let host = f.use.origin;
      try { host = new URL(f.use.origin).host; } catch { /* the origin as declared */ }
      out.push({ shimId: shim.id, shimName: shim.name, key: f.key, label: f.label, description: describeCredentialUse(f.use), host });
    }
  }
  return out;
}

/** A value for a placed secret, checked before it is sealed: what placeCredentials would refuse at dispatch is refused at entry. */
function secretValueProblem(value: string, use: { header?: string; format: string }): string | null {
  if (value === '') return 'enter a value';
  if (new TextEncoder().encode(value).length > CREDENTIAL_MAX_VALUE_BYTES) return `at most ${CREDENTIAL_MAX_VALUE_BYTES} bytes`;
  if (hasLoneSurrogate(value)) return 'that value is not well-formed text';
  const at = use.format.indexOf('{}');
  const formatted = use.format.slice(0, at) + value + use.format.slice(at + 2);
  if (use.header !== undefined && /[^ -~\u0080-ÿ\t]/.test(formatted)) return 'that value holds characters a header cannot carry';
  return null;
}

/**
 * The grants a fresh install approves in the install click (the review
 * listed each one, and the page asked Chrome for its site access with the
 * shim's own): written for the stored shim, each only with its access held
 * and only for a placed secret of that shim. Answers the keys left
 * unapproved; the settings page approves them later.
 */
async function approveAtInstall(shim: InstalledShim, keys: unknown): Promise<string[]> {
  if (!Array.isArray(keys) || !keys.length) return [];
  const fields = placedFields(shim.spec);
  const digest = manifestDigest(shim.spec, shim.handlers);
  const vdb = await vaultStore();
  const unapproved: string[] = [];
  const approved: string[] = [];
  for (const key of new Set(keys.filter((k): k is string => typeof k === 'string'))) {
    const field = fields.find((f) => f.key === key);
    if (!field) continue;
    const row: GrantRow = { shimId: shim.id, key, binding: credentialUseBinding(field.use), digest, grantedAt: Date.now() };
    const pattern = grantAccessPattern(row);
    if (!vaultOn() || pattern === null || !(await accessHeld(pattern))) { unapproved.push(key); continue; }
    await vdb.grants.put(row);
    approved.push(key);
  }
  if (approved.length) requestVaultRotation([shim.id]);
  return unapproved;
}

/** The vault's messages, from the settings page and the popup only (allowedFrom checked it); each shape is checked here. */
async function handleVault(msg: ToWorker & { type: string }): Promise<WorkerAnswer> {
  const problem = vaultMessageProblem(msg as unknown as Record<string, unknown>);
  if (problem) return { ok: false, error: problem };
  // The user's own activity in the extension's pages renews the idle window; a status read does not.
  if (msg.type !== 'vault.status') await vault.touch();
  const db = await store();
  switch (msg.type) {
    case 'vault.status': {
      const status = await vault.status();
      const view: VaultView = { state: status.state, expiresAt: status.expiresAt, lockAfterMs: status.lockAfterMs, grants: status.state === 'corrupt' ? [] : await currentGrants(), enabled: vaultOn() };
      return { ok: true, vault: view };
    }
    case 'vault.setup': return vault.setup(msg.passphrase);
    case 'vault.unlock': return vault.unlock(msg.passphrase);
    case 'vault.lock': await vault.lock(); return { ok: true };
    case 'vault.reset': {
      const before = await (await vaultStore()).grants.list();
      const done = await vault.reset(msg.passphrase);
      // Every grant went with the old vault: every vault shim's token rotates,
      // and the site access the grants owned goes back.
      if (done.ok) {
        await afterGrantChange('all');
        await releaseUnusedAccess([...grantAccessPatterns(before)]);
      }
      return done;
    }
    case 'vault.changePassphrase': return vault.changePassphrase(msg.current, msg.next);
    case 'vault.rotateKey': {
      const done = await vault.rotateDataKey(msg.passphrase);
      return done.ok ? { ok: true } : done;
    }
    case 'vault.setLockAfter': return vault.setLockAfter(msg.ms);
    case 'secrets.set':
    case 'secrets.clear': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      const use = placedUse(shim.spec, msg.key);
      if (!use) return { ok: false, error: `"${msg.key}" is not one of this shim's secret settings with a declared destination` };
      if (msg.type === 'secrets.set') {
        const bad = secretValueProblem(msg.value, use);
        if (bad) return { ok: false, error: bad };
        const done = await vault.setSecret(shim.id, msg.key, credentialUseBinding(use), msg.value);
        if (!done.ok) return done;
      } else {
        await vault.clearSecret(shim.id, msg.key);
      }
      // A handler reads whether it is set when it runs: the shim reboots on the open pages.
      await refreshOpenTabs(patternsFor(shim));
      return { ok: true };
    }
    case 'grants.list': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      const vdb = await vaultStore();
      const rows = new Map((await vdb.grants.listForShim(shim.id)).map((r) => [r.key, r] as const));
      const set = new Map((await vdb.secrets.listForShim(shim.id)).map((r: SecretRow) => [r.key, r.placement] as const));
      return { ok: true, name: shim.name, grants: grantViews(shim, rows, set) };
    }
    case 'grants.approve': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      const checked = checkApproval(shim, msg.key, msg.review);
      if (!checked.ok) return { ok: false, error: checked.error };
      // The page asked Chrome for the grant's site access in the same click;
      // without it nothing is approved.
      const pattern = grantAccessPattern(checked.row);
      if (pattern === null || !(await accessHeld(pattern))) {
        return { ok: false, error: `Access to ${grantOrigin(checked.row) ?? 'its site'} was not granted, so this was not approved.` };
      }
      const vdb = await vaultStore();
      const previous = await vdb.grants.get(shim.id, checked.row.key);
      await vdb.grants.put({ ...checked.row, grantedAt: Date.now() });
      await afterGrantChange([shim.id]);
      // Approving a field whose destination changed replaces the row that
      // owned the old one: its access goes back unless something else needs it.
      const replaced = accessReplaced(previous, checked.row);
      if (replaced !== null) await releaseUnusedAccess([replaced]);
      return { ok: true };
    }
    case 'grants.revoke': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      const vdb = await vaultStore();
      const row = await vdb.grants.get(shim.id, msg.key);
      if (await vdb.grants.delete(shim.id, msg.key)) {
        await afterGrantChange([shim.id]);
        const pattern = row ? grantAccessPattern(row) : null;
        if (pattern !== null) await releaseUnusedAccess([pattern]);
      }
      return { ok: true };
    }
    default:
      return { ok: false, error: 'unknown message' };
  }
}

// --- the mode ----------------------------------------------------------------------

/** The world a message came from: the isolated world (a content script) or the user-script world. */
type RuntimeWorld = ArbitratedWorld;

/** The mode as last measured. Read right after refreshMode. */
let modeNow: ExtensionMode = 'declarative';
/** The mode the registrations were last synced to; null before the first sync. */
let syncedMode: ExtensionMode | null = null;

async function refreshMode(): Promise<ExtensionMode> {
  modeNow = await detectMode();
  return modeNow;
}

/** Holds arbitration until this worker's first measurement: a wake starts on the initial guess above. */
const modeHold = createModeHold(refreshMode());

function fitsCapabilities(shim: InstalledShim, capabilities: PageHostCapabilities): boolean {
  return preflightSpec(shim.spec, capabilities).ok;
}

/** Does this shim fit the mode in force? One installed under full mode stays, disabled, while the browser runs declarative. */
function fitsMode(shim: InstalledShim): boolean {
  return fitsCapabilities(shim, caps(modeNow));
}

/**
 * What a runtime in `world` may run: the isolated world compiles nothing,
 * so it gets the declarative constant whatever the mode; the user-script
 * world gets full mode's while the mode is full, and the declarative one
 * once user scripts are disallowed again, so a page still open from
 * before drops its handler shims on its next sync.
 */
function capabilitiesForWorld(world: RuntimeWorld): PageHostCapabilities {
  return caps(world === 'user-script' && modeNow === 'full' ? 'full' : 'declarative');
}

// --- registration -----------------------------------------------------------------

let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

/** The registrations whose hosts the user has granted: one for a host withheld would only error; the shim waits for the grant. */
async function granted<T extends { matches: string[] }>(registrations: readonly T[]): Promise<T[]> {
  const out: T[] = [];
  for (const registration of registrations) {
    if (await chrome.permissions.contains({ origins: registration.matches })) out.push(registration);
  }
  return out;
}

// The user-script world's configuration, once per worker boot. Chrome keeps
// the configuration across the toggle going off and on, so a configureWorld
// that repeats it changes nothing and the renderers, whose copy the toggle
// cleared, never hear of it again: a page's user-script world then has no
// chrome.runtime.sendMessage and the runtime cannot reach the worker. A
// reset first makes the configure a change every renderer receives.
// (resetWorldConfiguration arrived in Chrome 128.)
let worldConfigured = false;
/** Configures the default world if this boot has not; answers whether it did (the vault worlds then need theirs again too). */
async function configureUserScriptWorld(): Promise<boolean> {
  if (worldConfigured) return false;
  await userScriptsApi().resetWorldConfiguration();
  await chrome.userScripts.configureWorld({ csp: USER_SCRIPT_WORLD_CSP, messaging: true });
  worldConfigured = true;
  return true;
}

/** chrome.userScripts with the members the bundled types may lack (worldId: Chrome 133; resetWorldConfiguration: 128). */
function userScriptsApi(): {
  resetWorldConfiguration(worldId?: string): Promise<void>;
  configureWorld(config: { worldId?: string; csp?: string; messaging?: boolean }): Promise<void>;
  register(scripts: VaultUserScriptRegistration[]): Promise<void>;
} {
  return chrome.userScripts as unknown as ReturnType<typeof userScriptsApi>;
}

let vaultRuntimeSource: Promise<string> | null = null;

/**
 * The vault registrations brought in line with the vault shims that should
 * run (enabled, fitting, granted), with any rotation asked for since the last
 * time. A failure is logged and leaves the state marked interrupted, so every
 * vault token is refused until a later sync recovers.
 */
async function syncVault(vaultShims: readonly InstalledShim[], configure: boolean): Promise<void> {
  const candidates: VaultCandidate[] = [];
  for (const shim of vaultShims) {
    const matches = patternsFor(shim);
    if (matches.length && (await chrome.permissions.contains({ origins: matches }))) candidates.push({ id: shim.id, name: shim.name, matches });
  }
  const rotation = vaultRotation;
  vaultRotation = new Set();
  const db = await store();
  try {
    await reconcileVault({
      load: () => Promise.resolve(vaultState),
      save: async (state) => {
        // The cache is a copy, published only once the store has it.
        const copy = structuredClone(state);
        await db.prefs.set(VAULT_STATE_KEY, copy);
        vaultState = copy;
        vaultOwnRun = copy.phase === 'running';
      },
      registeredIds: async () => (await chrome.userScripts.getScripts()).map((x) => x.id).filter((id) => id.startsWith(VAULT_SCRIPT_PREFIX)),
      unregister: (ids) => chrome.userScripts.unregister({ ids }),
      register: (registrations) => userScriptsApi().register(registrations),
      configureWorld: async (worldId, csp) => {
        // Reset first: Chrome keeps a world's configuration across the toggle
        // going off and on, so a repeat would never reach the renderers.
        await userScriptsApi().resetWorldConfiguration(worldId);
        await userScriptsApi().configureWorld({ worldId, csp, messaging: true });
      },
      runtimeSource: () => {
        vaultRuntimeSource ??= fetch(chrome.runtime.getURL('vault-content.js')).then((r) => r.text());
        return vaultRuntimeSource;
      },
      engineSource: engineBundle,
    }, { candidates, rotate: rotation === 'all' ? 'all' : [...rotation], configure });
  } catch (err) {
    // Whatever the store holds now, this worker answers no vault token until
    // a later sync recovers (it reads the persisted state, interrupted or not,
    // and an interrupted one revokes everything first).
    vaultState = { ...(vaultState ?? emptyVaultState()), phase: 'running' };
    vaultOwnRun = false;
    console.error('[shim] the vault registrations could not be synced; vault shims are off until the next sync', err instanceof Error ? err.message : String(err));
  }
}

async function syncRegistrations(): Promise<void> {
  await serialized(async () => {
    await vaultReady;
    const mode = await refreshMode();
    const fitting = (await (await store()).listShims()).filter(fitsMode);
    // The default world's registrations leave vault shims out: they run only in their own world.
    const shims = fitting.filter((shim) => !isVaultShim(shim));
    // Our content scripts go first in both modes: declarative mode replaces
    // them, full mode runs the engine in the user-script world alone (one
    // engine per document, and a mode flip leaves the other mode's
    // registrations behind).
    const existing = await chrome.scripting.getRegisteredContentScripts();
    const ours = existing.map((s) => s.id).filter((id) => shimIdFor(id) !== null);
    if (ours.length) await chrome.scripting.unregisterContentScripts({ ids: ours });
    if (mode === 'full') {
      const reconfigured = await configureUserScriptWorld();
      const registered = await chrome.userScripts.getScripts();
      const stale = registered.map((s) => s.id).filter((id) => shimIdFor(id) !== null);
      if (stale.length) await chrome.userScripts.unregister({ ids: stale });
      const wanted = await granted(userScriptRegistrationsFor(shims));
      if (wanted.length) await chrome.userScripts.register(wanted);
      await syncVault(fitting.filter((shim) => shim.enabled && isVaultShim(shim)), reconfigured);
    } else {
      // Full mode's user scripts, if any are left, are inert while the user
      // disallows user scripts, and the API to drop them is gone with it;
      // the next full-mode sync replaces them. The world configuration is
      // re-sent then too.
      worldConfigured = false;
      const wanted = await granted(registrationsFor(shims));
      if (wanted.length) await chrome.scripting.registerContentScripts(wanted);
    }
    syncedMode = mode;
  });
}

// --- the runtimes on open pages ---------------------------------------------------

// Every runtime holds a port to the worker: a full-mode runtime cannot
// receive a message (the user-script world has no onMessage), so the port
// is how the worker nudges it, and in both worlds its loss tells the
// runtime whether this extension instance is still there. Each port is
// one document's runtime; the map says which tab it is in. Content
// scripts connect on onConnect, user scripts on onUserScriptConnect.
// A port belongs to one document's runtime in one world, as one principal:
// the default world's runtime (at most one per tab, the arbitration below),
// or a vault shim's (one per vault world). A port is quarantined until its
// first message says which (vault.ts), and nothing is posted to it before.
interface RuntimeRecord {
  tabId: number;
  world: RuntimeWorld;
  documentId?: string;
  /** The URL the port's document loaded at (Chrome's sender.url, kept through in-page navigation): what its shims' paths are judged by. */
  url?: UrlParts;
  principal: Principal;
}
const runtimePorts = new Map<chrome.runtime.Port, RuntimeRecord>();
/** How long a new port may stay silent before its first message; then it is closed. */
const PORT_HELLO_MS = 3000;
const isDefaultRecord = (r: RuntimeRecord): boolean => r.principal.kind === 'default';
function post(port: chrome.runtime.Port, msg: ToRuntime): void {
  try {
    port.postMessage(msg);
  } catch {
    runtimePorts.delete(port);
  }
}
/**
 * Retire `loser` for `survivor`. The loser says as it goes whether it had
 * run anything; only then can its teardown have taken stylesheets or
 * tokens the survivor shares, and only then does the survivor reboot.
 */
function retireFor(loser: chrome.runtime.Port, survivor: chrome.runtime.Port): void {
  loser.onMessage.addListener((msg: unknown) => {
    if (isFromRuntime(msg) && msg.type === 'retiring' && msg.booted) post(survivor, { type: 'reboot' });
  });
  post(loser, { type: 'retire' });
}

function acceptRuntimePort(world: RuntimeWorld): (port: chrome.runtime.Port) => void {
  return (port) => {
    const tabId = port.sender?.tab?.id;
    if (port.name !== RUNTIME_PORT || tabId === undefined || (port.sender?.frameId ?? 0) !== 0) {
      port.disconnect();
      return;
    }
    const documentId = (port.sender as { documentId?: unknown } | undefined)?.documentId;
    const doc = typeof documentId === 'string' ? documentId : undefined;
    const url = urlPartsOf(port.sender?.url);
    let first = true;
    const silent = setTimeout(() => { if (first) { first = false; disconnectQuietly(port); } }, PORT_HELLO_MS);
    port.onMessage.addListener((msg: unknown) => {
      if (!isFromRuntime(msg)) return;
      if (first) {
        first = false;
        clearTimeout(silent);
        void classifyPort(port, world, tabId, doc, url, msg);
        return;
      }
      // An ack counts only on the port its nudge went to.
      if (msg.type === 'ack') pendingAcks.get(msg.seq)?.(port, msg);
    });
  };
}

function disconnectQuietly(port: chrome.runtime.Port): void {
  try { port.disconnect(); } catch { /* already gone */ }
}

/** The port's first message decides it: a default-world runtime's hello, or a vault world's token. Anything else closes it. */
async function classifyPort(port: chrome.runtime.Port, world: RuntimeWorld, tabId: number, documentId: string | undefined, url: UrlParts | null, first: FromRuntime): Promise<void> {
  if (first.type === 'hello') {
    acceptDefaultPort(port, world, tabId, documentId, url);
    return;
  }
  if (first.type === 'auth') {
    const principal = await principalFor(world, first.token);
    if (principal?.kind === 'vault') {
      runtimePorts.set(port, { tabId, world, ...(documentId !== undefined ? { documentId } : {}), ...(url ? { url } : {}), principal });
      port.onDisconnect.addListener(() => { runtimePorts.delete(port); });
      notifyPortWaiters(tabId, port);
      post(port, { type: 'sync' });
      return;
    }
  }
  disconnectQuietly(port);
}

function acceptDefaultPort(port: chrome.runtime.Port, world: RuntimeWorld, tabId: number, documentId: string | undefined, url: UrlParts | null): void {
  {
    const record = (w: RuntimeWorld): RuntimeRecord => ({ tabId, world: w, ...(documentId !== undefined ? { documentId } : {}), ...(url ? { url } : {}), principal: DEFAULT_PRINCIPAL });
    // One runtime per page. Two can meet when a handover and a reconnect
    // cross (a holder's port down for the moment, the other world's
    // runtime injected beside it, the holder reconnecting later): the one
    // that does not fit the mode is retired, whichever connected first,
    // and the survivor reboots if the loser had run, since the loser's
    // teardown takes stylesheets and tokens the survivor's rules share
    // (arbitrate.ts).
    // The page's mark is only a hint; this is the decision.
    const rival = [...runtimePorts].find(([, r]) => r.tabId === tabId && r.world !== world && isDefaultRecord(r));
    if (rival) {
      if (!modeHold.settled()) {
        // Looks again after the wait: either runtime may have gone by then.
        modeHold.hold(port, () => { acceptDefaultPort(port, world, tabId, documentId, url); });
        return;
      }
      const [rivalPort, { world: rivalWorld }] = rival;
      const verdict = arbitrate(rivalWorld, world, modeNow);
      if (verdict?.retire === 'incoming') {
        retireFor(port, rivalPort);
        return;
      }
      runtimePorts.delete(rivalPort);
      runtimePorts.set(port, record(world));
      port.onDisconnect.addListener(() => { runtimePorts.delete(port); });
      retireFor(rivalPort, port);
      return;
    }
    runtimePorts.set(port, record(world));
    port.onDisconnect.addListener(() => { runtimePorts.delete(port); });
    notifyPortWaiters(tabId, port);
    // A connection is a runtime that may have missed a change: the worker
    // it held a port to went away (idled out) and the change happened
    // before this one reconnected, when no port was there to nudge. So
    // every connection starts with a look at what runs there.
    post(port, { type: 'sync' });
  }
}
chrome.runtime.onConnect.addListener(acceptRuntimePort('isolated'));
const onUserScriptConnect = (chrome.runtime as { onUserScriptConnect?: chrome.events.Event<(port: chrome.runtime.Port) => void> }).onUserScriptConnect;
if (onUserScriptConnect) onUserScriptConnect.addListener(acceptRuntimePort('user-script'));

/** The engine and the runtime into `tabId`, or the runtime alone where the engine already runs, in the mode's world. */
async function injectRuntime(tabId: number, mode: ExtensionMode): Promise<void> {
  const [engine, runtime] = RUNTIME_FILES;
  if (engine === undefined || runtime === undefined) return;
  if (mode === 'full') {
    // The default world only: a vault shim's world is never injected into an
    // open document (vault.ts), it comes with the next load.
    const target = { tabId };
    const [probe] = await chrome.userScripts.execute({ target, js: [{ code: 'typeof ShimCore !== "undefined"' }] });
    const js: [{ file: string }, ...{ file: string }[]] = probe?.result === true ? [{ file: runtime }] : [{ file: engine }, { file: runtime }];
    await chrome.userScripts.execute({ target, js });
    return;
  }
  const target = { tabId };
  const [probe] = await chrome.scripting.executeScript({
    target,
    func: () => typeof (globalThis as { ShimCore?: unknown }).ShimCore !== 'undefined',
  });
  // The engine is one instance per document: re-running its bundle would
  // give a second instance that cannot order its rules against the
  // first's, so a document that has it gets the runtime alone.
  const files = probe?.result === true ? [runtime] : [engine, runtime];
  await chrome.scripting.executeScript({ target, files });
}

// Every open document looks again at what runs there. First a nudge to
// every runtime: over its port, and a message to its tab for an
// isolated-world runtime; a document that runs the runtime syncs on it
// (content.ts), and the nudge needs no site access, so it reaches a page
// whose site the extension can no longer touch (access revoked) and the
// shims that no longer run there are torn down. In full mode an
// isolated-world runtime (a page loaded while user scripts were off) is
// retired instead, since it can never compile a handler: it tears down
// and drops its mark, and the page is treated as one with no runtime.
// Then, for the tabs on `patterns` that did not answer (no runtime yet: a
// shim just enabled on a page loaded before, a page loaded while the mode
// had nothing registered, a page just retired), the engine and the
// runtime are injected in the mode's world; the user-script runtime waits
// for the retired one's mark to go before it boots. Every tab is best
// effort: one the extension cannot reach is skipped.
// Refreshes queue behind registration syncs and each other: two at once
// would both find a tab without a runtime and inject the engine twice.
function refreshOpenTabs(patterns: readonly string[]): Promise<void> {
  return serialized(() => refreshOpenTabsNow(patterns));
}

async function refreshOpenTabsNow(patterns: readonly string[]): Promise<void> {
  const mode = modeNow;
  const answered = new Set<number>();
  // What an isolated-world runtime is told: in full mode it leaves, and a
  // user-script runtime is injected in its place.
  const toIsolated: ToRuntime = mode === 'full' ? { type: 'retire' } : { type: 'sync' };
  for (const [port, record] of runtimePorts) {
    const nudge: ToRuntime = record.world === 'isolated' ? toIsolated : { type: 'sync' };
    post(port, nudge);
    // A vault world's runtime looks again too (a revoked token tears it down),
    // but it is not the tab's default runtime: that one may still be missing.
    if (nudge.type === 'sync' && isDefaultRecord(record) && runtimePorts.has(port)) answered.add(record.tabId);
  }
  let all: chrome.tabs.Tab[];
  try {
    all = await chrome.tabs.query({});
  } catch {
    return;
  }
  await Promise.all(all.map(async (tab) => {
    if (tab.id === undefined || answered.has(tab.id)) return;
    try {
      const answer: unknown = await chrome.tabs.sendMessage(tab.id, toIsolated);
      if (toIsolated.type === 'sync' && typeof answer === 'object' && answer !== null && (answer as { ok?: unknown }).ok === true) answered.add(tab.id);
    } catch {
      // No runtime in that tab.
    }
  }));
  if (patterns.length === 0) return;
  let tabs: chrome.tabs.Tab[];
  try {
    tabs = await chrome.tabs.query({ url: [...patterns] });
  } catch {
    return;
  }
  await Promise.all(tabs.map(async (tab) => {
    if (tab.id === undefined || answered.has(tab.id)) return;
    try {
      await injectRuntime(tab.id, mode);
    } catch {
      // Not reachable: nothing to refresh there.
    }
  }));
}

/** Does the extension hold access to every host the shim names? Revoked access stops the shim everywhere. */
async function hostsGranted(shim: InstalledShim): Promise<boolean> {
  const origins = patternsFor(shim);
  if (origins.length === 0) return false;
  try {
    return await chrome.permissions.contains({ origins });
  } catch {
    return false;
  }
}

/** The patterns of every shim that runs in this mode and whose hosts are held: where an open page may need the runtime. */
async function activePatterns(): Promise<string[]> {
  await vaultReady;
  // Vault shims are left out: their world is never injected into an open page.
  const shims = (await (await store()).listShims()).filter((shim) => shim.enabled && fitsMode(shim) && !isVaultShim(shim));
  const out = new Set<string>();
  for (const shim of shims) {
    if (await hostsGranted(shim)) for (const pattern of patternsFor(shim)) out.add(pattern);
  }
  return [...out];
}

/**
 * The mode measured again; when it differs from the one the registrations
 * were synced to, they are synced again and every open page looks again
 * (a page open from the other mode drops what it may no longer run; one
 * loaded while nothing was registered gets the runtime). Serialized with
 * the syncs so two navigations in a row do not sync twice.
 */
let reconciling: Promise<void> = Promise.resolve();
function reconcileMode(): Promise<void> {
  reconciling = reconciling.then(async () => {
    const mode = await refreshMode();
    if (syncedMode === mode) return;
    await syncRegistrations();
    await refreshOpenTabs(await activePatterns());
  }, () => undefined);
  return reconciling;
}

// The first boot of this extension instance (installed, updated, reloaded,
// enabled again): the documents already open ran the previous instance's
// runtime, which tore its shims down when that instance went, so they get
// this one's. A worker that merely idled out and restarted is the same
// instance, and its runtimes reconnect their ports on their own.
// chrome.storage.session lives exactly as long as an instance.

// A draft is a shim a session created and never committed. Its session
// died with the worker that ran it (a finish would have settled it), so
// the next worker removes it, with the grant it alone needed, before any
// registration or bridge connection could serve it.
async function sweepDrafts(): Promise<void> {
  const db = await store();
  for (const shim of await db.listShims()) {
    if (!shim.sessionDraft) continue;
    await db.deleteShim(shim.id);
    await releaseUnusedAccess(patternsFor(shim));
  }
}

async function bootRefresh(): Promise<void> {
  const { booted } = await chrome.storage.session.get('booted');
  await sweepDrafts();
  // Secrets and grants of shims that are gone (a removal that died midway).
  try {
    await (await vaultStore()).sweep(new Set((await (await store()).listShims()).map((x) => x.id)));
    await dropGrantsWithoutAccess();
  } catch (err) {
    console.error('[shim] could not sweep the vault store', err instanceof Error ? err.message : String(err));
  }
  await syncRegistrations();
  if (booted === true) return;
  await chrome.storage.session.set({ booted: true });
  await refreshOpenTabs(await activePatterns());
}

// Install and update clear user scripts: every vault token rotates, and the
// vault locks (its session record goes with the old instance anyway). A
// browser start rotates nothing: the registrations and
// tokens of the last session come back with it, so the tabs it restores keep
// their vault worlds; the vault itself starts locked (chrome.storage.session
// is gone).
// A Chrome update fires onInstalled too ('chrome_update'), and clears nothing:
// it rotates nothing either.
const installEvents: string[] = [];
chrome.runtime.onInstalled.addListener((details) => {
  if (SHIM_EXTENSION_TEST_BUILD) installEvents.push(details.reason);
  if (details.reason === 'install' || details.reason === 'update') {
    requestVaultRotation('all');
    void vault.lock();
  }
  void syncRegistrations();
});
chrome.runtime.onStartup.addListener(() => { void syncRegistrations(); });
// Site access revoked (chrome://extensions) stops the scripts that needed it
// and tears the shims down on the pages already open; access granted again
// (or granted for a shim whose install never got it) brings them back.
chrome.permissions.onRemoved.addListener(() => {
  void dropGrantsWithoutAccess().catch((err: unknown) => {
    console.error('[shim] could not drop grants whose access went', err instanceof Error ? err.message : String(err));
  }).then(() => syncRegistrations()).then(() => refreshOpenTabs([]));
});
chrome.permissions.onAdded.addListener((added) => {
  void syncRegistrations().then(() => refreshOpenTabs(added.origins ?? []));
});
// A page load is the moment a mode flip shows: the toggle fires no event,
// so each top-frame navigation measures the mode again, and a page that
// loaded with nothing registered for the new mode gets the runtime.
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  void reconcileMode();
});
void bootRefresh();

// --- answers ---------------------------------------------------------------------

function specVersion(spec: { version?: unknown }): number {
  return typeof spec.version === 'number' && Number.isFinite(spec.version) ? spec.version : 1;
}

async function summary(db: ShimStore, shim: InstalledShim, vaultLocked: boolean): Promise<ShimSummary> {
  const ruleIds = new Set((shim.spec.rules ?? []).map((r) => r.id));
  const review: ReviewItem[] = (await db.ruleState.listForShim(shim.id))
    .filter((r) => r.quarantine && ruleIds.has(r.ruleId))
    .map((r) => ({ ruleId: r.ruleId, reason: r.quarantine?.reason ?? '', occurredAt: r.quarantine?.occurredAt ?? 0 }))
    .sort((a, b) => b.occurredAt - a.occurredAt);
  return {
    id: shim.id,
    name: shim.name,
    enabled: shim.enabled,
    hosts: [...(shim.spec.match?.hosts ?? [])],
    installedAt: shim.installedAt,
    ruleCount: (shim.spec.rules ?? []).length,
    // A vault shim runs only in its own user-script world: never in declarative mode.
    needsFullMode: !fitsMode(shim) || (isVaultShim(shim) && modeNow !== 'full'),
    version: specVersion(shim.spec),
    review,
    ...(typeof shim.spec.description === 'string' && shim.spec.description.trim() ? { description: shim.spec.description.trim() } : {}),
    ...(typeof shim.spec.intent === 'string' && shim.spec.intent.trim() ? { intent: shim.spec.intent.trim() } : {}),
    settingsCount: settingsFields(shim.spec).length,
    waitingForVault: vaultLocked && isVaultShim(shim) && shim.enabled,
    ...(await (async () => {
      const need = setupNeed(shim.spec, await db.settings.get(shim.id), await secretPresenceFor(shim));
      return { needsSetup: need !== null, setupNeed: need };
    })()),
    ...(isVaultShim(shim) ? { vault: { overlapping: vaultState?.refused[shim.id] ?? null } } : {}),
  };
}

// --- removing a shim ---------------------------------------------------------------
//
// The popup's Remove takes effect at once (the shim stops and leaves the
// lists) and is final once the undo window passes. What is pending lives in
// local storage, so a worker that idles out, or a browser that quits, inside
// the window still finishes it on its next start.

const REMOVE_ALARM = 'finish-removals';
const PENDING_REMOVALS_KEY = 'pendingRemovals';
/**
 * `finalizing`: past its Undo and being deleted; kept until the deletion is
 * done, so an interrupted one is finished on the next start. `release`: the
 * site access it held, written before its rows go, so a restart between the
 * deletion and the release still gives the access back.
 */
type PendingRemovals = Record<string, { at: number; wasEnabled: boolean; finalizing?: true; release?: string[] }>;

async function pendingRemovals(): Promise<PendingRemovals> {
  try {
    const got = (await chrome.storage.local.get(PENDING_REMOVALS_KEY))[PENDING_REMOVALS_KEY];
    if (typeof got !== 'object' || got === null) return {};
    const out: PendingRemovals = {};
    for (const [id, v] of Object.entries(got as Record<string, unknown>)) {
      const r = v as { at?: unknown; wasEnabled?: unknown } | null;
      if (!r || typeof r.at !== 'number' || typeof r.wasEnabled !== 'boolean') continue;
      const extra = r as { finalizing?: unknown; release?: unknown };
      out[id] = {
        at: r.at, wasEnabled: r.wasEnabled,
        ...(extra.finalizing === true ? { finalizing: true as const } : {}),
        ...(Array.isArray(extra.release) ? { release: extra.release.filter((p): p is string => typeof p === 'string') } : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

// Every change to the list is a read, a change and a write: one at a time, so
// two removals close together (or a removal beside the finishing pass) never
// write over each other's entry.
let removalsChain: Promise<unknown> = Promise.resolve();
function changeRemovals<T>(change: (pending: PendingRemovals) => T): Promise<T> {
  const next = removalsChain.then(async () => {
    const pending = await pendingRemovals();
    const out = change(pending);
    await chrome.storage.local.set({ [PENDING_REMOVALS_KEY]: pending });
    return out;
  });
  removalsChain = next.catch(() => undefined);
  return next;
}

/** Takes `id` off the list; answers the entry it had, if any. */
const takeRemoval = (id: string): Promise<PendingRemovals[string] | undefined> => changeRemovals((pending) => {
  const entry = pending[id];
  delete pending[id];
  return entry;
});

/** Undo: takes `id` off the list unless its deletion has begun. */
const undoRemoval = (id: string): Promise<PendingRemovals[string] | undefined> => changeRemovals((pending) => {
  const entry = pending[id];
  if (!entry || entry.finalizing) return undefined;
  delete pending[id];
  return entry;
});

/** Deletes a shim and everything it holds, and gives back the site access only it needed; false when some of that access is still held. */
async function uninstall(db: ShimStore, shim: InstalledShim): Promise<boolean> {
  await sessions.preempt(shim.id);
  const grantPatterns = [...grantAccessPatterns(await (await vaultStore()).grants.listForShim(shim.id))];
  await db.deleteShim(shim.id);
  await syncRegistrations();
  // Open pages tear the shim down while its hosts are still ours; the
  // release comes after, with the access its grants owned.
  await refreshOpenTabs(patternsFor(shim));
  return releaseUnusedAccess([...patternsFor(shim), ...grantPatterns]);
}

/** Every removal whose undo window has passed, made final. */
async function finishRemovals(): Promise<void> {
  // The due entries are marked first, so an Undo arriving meanwhile is refused;
  // each comes off the list only once its deletion is done, so one interrupted
  // (Chrome quit, a failure) is finished on a later pass.
  const due = await changeRemovals((pending) => {
    const ids = Object.entries(pending).filter(([, r]) => r.finalizing || Date.now() - r.at >= REMOVE_UNDO_MS).map(([id]) => id);
    for (const id of ids) {
      const entry = pending[id];
      if (entry) pending[id] = { ...entry, finalizing: true };
    }
    return ids;
  });
  if (due.length) {
    const db = await store();
    for (const id of due) {
      try {
        const shim = await db.getShim(id);
        if (shim) {
          const release = [...patternsFor(shim), ...grantAccessPatterns(await (await vaultStore()).grants.listForShim(shim.id))];
          await changeRemovals((pending) => { const entry = pending[id]; if (entry) pending[id] = { ...entry, release }; });
          // Access Chrome didn't give back keeps the entry, for the next pass.
          if (!(await uninstall(db, shim))) continue;
        } else {
          // Deleted on an earlier pass that stopped before giving its access back.
          const entry = (await pendingRemovals())[id];
          if (entry?.release?.length && !(await releaseUnusedAccess(entry.release))) continue;
        }
        await takeRemoval(id);
      } catch (err) {
        console.error('[shim] a removal could not finish; it is tried again', err instanceof Error ? err.message : String(err));
      }
    }
  }
  if (Object.keys(await pendingRemovals()).length) void chrome.alarms.create(REMOVE_ALARM, { when: Date.now() + REMOVE_UNDO_MS }).catch(() => undefined);
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === REMOVE_ALARM) void finishRemovals().catch((err: unknown) => console.error('finishing removals', err));
});
void finishRemovals().catch(() => undefined);

// --- the sessions as the popup and settings show them --------------------------------

/** Which tab each session's shim is being worked on in, by shim id, while its page is open. */
const sessionTabs = new Map<string, { tabId: number; hostname: string; at: number }>();

async function sessionViews(db: ShimStore): Promise<SessionView[]> {
  const out: SessionView[] = [];
  for (const info of sessions.registry.list()) {
    if (info.kind !== 'shim' || info.state !== 'open') continue;
    const shim = await db.getShim(info.artifactId);
    const tab = sessionTabs.get(info.artifactId);
    out.push({
      sessionId: info.sessionId,
      agent: info.agent,
      intent: info.intent,
      shimId: info.artifactId,
      shimName: shim?.name ?? 'A shim',
      created: shim?.sessionDraft !== undefined,
      tabId: tab?.tabId ?? null,
      hostname: tab?.hostname ?? null,
      startedAt: tab?.at ?? null,
    });
  }
  return out;
}

// --- what the engine reports -------------------------------------------------------
//
// The deterministic rebase ladder runs in the page; the worker keeps what it
// reports, as main does (rebase.ts has the pure part). A document's own
// shim id is the only one it may report for (runsOn), and a composite id
// (a preview's) is never durable state.

async function recordBaseline(db: ShimStore, shimId: string, host: string, payload: RuntimeEventPayload): Promise<void> {
  if (typeof payload.bundleHash !== 'string' || !payload.bundleHash) return;
  await db.baselines.record(shimId, host, pagePathKey(payload.path), payload.bundleHash);
}

async function ruleStateFor(db: ShimStore, shimId: string, ruleId: string) {
  return (await db.ruleState.get(shimId, ruleId)) ?? emptyRuleState(shimId, ruleId);
}

/**
 * Per shim, the spec write in flight; the next waits for it. Every write
 * that reads the spec, computes and writes (an event kept, a restore) runs
 * in here, so two never read one version and both write the next.
 */
const ingesting = new Map<string, Promise<void>>();
function chained<T>(shimId: string, work: () => Promise<T>): Promise<T> {
  const run = (ingesting.get(shimId) ?? Promise.resolve()).then(work);
  ingesting.set(shimId, run.then(() => undefined, () => undefined));
  return run;
}

/** One engine event from the runtime of `shim` on `page`; answers whether the open pages should look again. */
async function ingestEvent(db: ShimStore, shim: InstalledShim, page: { hostname: string }, kind: string, payload: RuntimeEventPayload): Promise<boolean> {
  const ruleId = typeof payload.ruleId === 'string' ? payload.ruleId : null;
  switch (kind) {
    case 'rule-rebase': {
      if (!ruleId || !eventFormMatches(shim.spec, shim.handlers, ruleId, payload.form)) return false;
      // The page kind's baseline advances with the rebase, before the page is
      // served its baseline again, so the re-run sees no deploy.
      await recordBaseline(db, shim.id, page.hostname, payload);
      const out = rebasedSpec(shim.spec, ruleId, payload.anchor, payload.bundleHash);
      if (!out) return false;
      // The engine's own rebase, reported by a world this shim runs in (the
      // caller checked the principal), re-binds its grants only when nothing
      // but anchors moved; anything else leaves them suspended.
      const rebind = placedFields(shim.spec).length ? rebindDigest(shim.spec, out.spec, shim.handlers) : null;
      if (!(await db.reviseSpec(shim.id, out.spec, shim.handlers, 'rebase', specVersion(shim.spec)))) return false;
      if (rebind && rebind.from !== rebind.to) await (await vaultStore()).grants.rebind(shim.id, rebind.from, rebind.to);
      // Healed: whatever review it was held for no longer applies, and its
      // fingerprint is the rebase's now, committed, never captured over.
      const state = await ruleStateFor(db, shim.id, ruleId);
      if (state.quarantine || state.capture) await db.ruleState.put({ ...state, quarantine: undefined, capture: undefined });
      console.log(`[shim] auto-rebase (${String(payload.strategy)}${payload.via ? ` via ${String(payload.via)}` : ''}) ${shim.id}/${ruleId}: spec v${out.version}`);
      return true;
    }
    case 'spec-bundle-update': {
      await recordBaseline(db, shim.id, page.hostname, payload);
      const next = refreshedSpec(shim.spec, payload.bundleHash);
      if (next) await db.amendSpec(shim.id, next, specVersion(shim.spec));
      return false;
    }
    case 'rule-witness': {
      if (!ruleId || !eventFormMatches(shim.spec, shim.handlers, ruleId, payload.form)) return false;
      const state = await ruleStateFor(db, shim.id, ruleId);
      const out = capturedSpec(shim.spec, ruleId, state.capture, payload);
      if (!out) return false;
      if (await db.amendSpec(shim.id, out.spec, specVersion(shim.spec))) await db.ruleState.put({ ...state, capture: out.capture });
      return false;
    }
    case 'rule-status': {
      if (!ruleId || typeof payload.matched !== 'number' || payload.matched <= 0 || typeof payload.path !== 'string') return false;
      const state = await ruleStateFor(db, shim.id, ruleId);
      await db.ruleState.put({ ...state, paths: rememberPath(state.paths, payload.path, Date.now()) });
      return false;
    }
    case 'rule-quarantined': {
      if (!ruleId || !eventFormMatches(shim.spec, shim.handlers, ruleId, payload.form)) return false;
      const state = await ruleStateFor(db, shim.id, ruleId);
      // A miss on a page kind the rule has never applied on is a wrong-page
      // miss, not a break: no review.
      if (!escalationAllowed(state.paths, payload.path)) return false;
      await db.ruleState.put({ ...state, quarantine: quarantineFrom(payload, Date.now()) });
      return false;
    }
    default:
      return false;
  }
}

/**
 * The `.shim` file a shim exports as: its spec as it stands, its handlers and
 * the envelope's other fields. Its saved data and its authoring history (the
 * exchange that made it) come only when asked for: both can hold the person's
 * own content.
 */
async function exportFile(db: ShimStore, shim: InstalledShim, withData: boolean): Promise<string> {
  const userData = withData ? await db.userData.listForShim(shim.id) : [];
  const { authoringHistory, ...envelope } = shim.envelope;
  const file: Record<string, unknown> = { ...envelope, ...(withData && authoringHistory !== undefined ? { authoringHistory } : {}), format: SHIM_FILE_FORMAT, name: shim.name, spec: shim.spec, handlers: shim.handlers };
  if (userData.length) file.userData = userData;
  return JSON.stringify(file, null, 2);
}

function fileNameFor(name: string): string {
  const stem = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'shim';
  return `${stem}.shim`;
}

/**
 * Where a shim is judged to run: the URL a document loaded at, whose parts
 * its `match.paths` decide (path-scope.ts), or ANY_PAGE where paths don't
 * limit (a preview), or where the page can't be known and assuming the shim
 * runs is the cautious answer.
 */
const ANY_PAGE = Symbol('any page');
type PageAt = UrlParts | null | typeof ANY_PAGE;

/** Does `shim` run on the sender's page for a runtime with `capabilities`? Enabled, fits, its hosts and paths cover the page, and the extension has the hosts. */
async function runsOn(shim: InstalledShim, page: { hostname: string; port: string }, capabilities: PageHostCapabilities, at: PageAt): Promise<boolean> {
  if (!shim.enabled || !fitsCapabilities(shim, capabilities)) return false;
  if (!hostMatches(shim.spec.match?.hosts, page.hostname, page.port || undefined)) return false;
  if (at !== ANY_PAGE && !pathsCover(shim.spec, at)) return false;
  return hostsGranted(shim);
}

/**
 * Cascade priority from the shim's rank: higher wins in the engine, the top
 * of the list (rank 1) wins here, and it depends on nothing but the shim's
 * own rank, so installing or removing another shim never changes it.
 */
export function priorityForRank(rank: number): number {
  return -rank;
}

async function bundleFor(page: { hostname: string; port: string; pathname: string }, at: UrlParts | null, world: RuntimeWorld, principal: Principal): Promise<BundledShim[]> {
  const capabilities = capabilitiesForWorld(world);
  const withHandlers = capabilities === caps('full');
  const db = await store();
  const shims = await db.listShims();
  const out: BundledShim[] = [];
  for (const shim of shims) {
    // The default world gets every shim but the vault shims; a vault world its own shim alone.
    if (!mayActFor(shim, principal)) continue;
    if (!(await runsOn(shim, page, capabilities, at))) continue;
    // Handler source goes only where it compiles: the user-script world, in full mode.
    const handlers = withHandlers ? { ...shim.handlers } : {};
    // The deploy baseline a page is judged against is its own page kind's,
    // never the shim-wide one: a multi-page site loads a different bundle per
    // page kind. No baseline for this kind → the engine judges no deploy, and
    // a clean resolve records one.
    const baseline = baselineForPath(await db.baselines.forHost(shim.id, page.hostname), page.pathname);
    const spec = { ...shim.spec, bundleHash: baseline ?? undefined };
    // Read the values only for a shim that declares settings: every page load runs this.
    const settings = settingsFields(shim.spec).length ? settingsKey(shim.spec, await db.settings.get(shim.id), await secretPresenceFor(shim)) : undefined;
    out.push({
      id: shim.id, spec, priority: priorityForRank(shim.rank), version: specVersion(shim.spec), handlers, forms: ruleForms(shim.spec, shim.handlers),
      ...(settings !== undefined ? { settingsKey: settings } : {}),
    });
  }
  return out;
}

async function handle(msg: ToWorker, from: SenderContext, world: RuntimeWorld, principal: Principal): Promise<WorkerAnswer> {
  if (!allowedFrom(msg.type, from)) return { ok: false, error: 'not from a sender this message is answered for' };
  // A vault world sends runtime messages only; everything else is the default principal's.
  if (principal.kind === 'vault' && from.kind !== 'content') return { ok: false, error: 'not from a sender this message is answered for' };
  await vaultReady;
  // Every message is a moment the mode may have flipped since the last look.
  await reconcileMode();
  if (VAULT_MESSAGES.has(msg.type)) return handleVault(msg);
  const db = await store();
  // A content message is about the sender's own page and one of the shims
  // that run there; the page named in a message body would be the page's word.
  const page = from.kind === 'content' ? from : null;
  // The URL the sender's document loaded at, which its shims' paths are judged by.
  const at: UrlParts | null = page ? { pathname: page.pathname, search: page.search, hash: page.hash } : null;
  switch (msg.type) {
    case 'bundle': {
      if (!page) return { ok: false, error: 'no page' };
      // The holds a session has on this tab, current as of this sequence.
      const shims = await bundleFor(page, at, world, principal);
      const held = page.tabId === undefined ? undefined : hostOnTab(page.tabId)?.heldAll();
      await holdSeqReady;
      return { ok: true, mode: modeNow, shims, ...(held ? { held } : {}), holdSeq };
    }
    case 'storage': {
      if (!page) return { ok: false, error: 'no page' };
      const shim = await db.getShim(msg.shimId);
      if (!shim || !mayActFor(shim, principal) || !(await runsOn(shim, page, capabilitiesForWorld(world), at))) return { ok: false, error: 'not a shim of this page' };
      const scope = { shimId: shim.id, origin: page.origin };
      const key = typeof msg.key === 'string' ? msg.key : '';
      switch (msg.method) {
        case 'get': return { ok: true, value: await db.userData.get(scope, key) };
        case 'set': return { ok: true, value: await db.userData.set(scope, key, msg.value) };
        case 'delete': return { ok: true, value: await db.userData.delete(scope, key) };
        case 'list': return { ok: true, value: await db.userData.list(scope) };
        default: return { ok: false, error: 'unknown storage method' };
      }
    }
    case 'settings': {
      // The shim's declared keys only, resolved against what the user set;
      // like storage, only for a shim that runs on the sender's page.
      if (!page) return { ok: false, error: 'no page' };
      const shim = await db.getShim(msg.shimId);
      if (!shim || !mayActFor(shim, principal) || !(await runsOn(shim, page, capabilitiesForWorld(world), at))) return { ok: false, error: 'not a shim of this page' };
      const stored = await db.settings.get(shim.id);
      const secrets = await secretPresenceFor(shim);
      return { ok: true, value: msg.method === 'getAll' ? settingsTransport(shim.spec, stored, secrets) : valueForHandler(shim.spec, stored, msg.key, secrets) };
    }
    case 'fetch': {
      // The broker answers a handler of a shim that runs here, in a world
      // where handlers run (fetch is a full-mode member).
      if (!page) return { ok: false, error: 'no page' };
      const shim = await db.getShim(msg.shimId);
      const capabilities = capabilitiesForWorld(world);
      if (!shim || !mayActFor(shim, principal) || !(await runsOn(shim, page, capabilities, at))) return { ok: false, error: 'not a shim of this page' };
      if (!capabilities.apiMembers.includes('fetch')) return { ok: false, error: 'api.fetch runs only with user scripts on' };
      const secrets = typeof msg.opts === 'object' && msg.opts !== null ? (msg.opts as { secrets?: unknown }).secrets : undefined;
      if (secrets !== undefined) {
        // A secret goes only from the shim's own world, with the vault on.
        if (!vaultOn() || capabilities.secretSettings !== 'declared' || principal.kind !== 'vault' || principal.shimId !== shim.id) {
          return { ok: true, value: { ok: false, error: 'secret settings are not available here' } };
        }
        const value = await runCredentialFetch({ shimId: shim.id, tabId: page.tabId, documentId: page.documentId, url: msg.url, opts: msg.opts }, credentialDeps, credentialBudget);
        return { ok: true, value };
      }
      return { ok: true, value: await brokerFetch(msg.url, msg.opts, brokerDepsFor(shim.spec.match?.hosts)) };
    }
    case 'event': {
      if (!page) return { ok: false, error: 'no page' };
      const shimId = msg.shimId;
      const capabilities = capabilitiesForWorld(world);
      // One shim's events are kept one after another: two rebases reported
      // by one document (two rules healed in one pass) each read the spec
      // the other wrote, so neither overwrites the other's anchor.
      return chained(shimId, async (): Promise<WorkerAnswer> => {
        const shim = await db.getShim(shimId);
        if (!shim || !mayActFor(shim, principal) || !(await runsOn(shim, page, capabilities, at))) return { ok: false, error: 'not a shim of this page' };
        let changed = false;
        try {
          changed = await ingestEvent(db, shim, page, msg.kind, msg.payload);
        } catch (err) {
          console.error(`[shim] could not keep a ${msg.kind} event for ${shim.id}`, err);
        }
        // A rebased spec re-applies on the open pages: the runtime reconciles
        // on the version and boots the shim again with the healed anchor.
        if (changed) void refreshOpenTabs(patternsFor(shim));
        return { ok: true };
      });
    }
    // The pages ask for the mode when the person may just have changed it on
    // chrome://extensions (the toggle fires no event): measure it again first.
    case 'mode':
      await reconcileMode();
      return { ok: true, mode: modeNow, vault: vaultOn() };
    case 'shims.list': {
      await reconcileMode();
      const removing = await pendingRemovals();
      const all = await db.listShims();
      const shims = all.filter((shim) => !removing[shim.id]);
      const vaultLocked = vaultOn() && (await vault.status()).state === 'locked';
      const summaries: ShimSummary[] = [];
      for (const shim of shims) summaries.push(await summary(db, shim, vaultLocked));
      // Every removal Undo can still reach, so any page (a reopened popup
      // too) offers it for as long as the worker keeps it.
      const now = Date.now();
      const undoable: RemovingShim[] = all.flatMap((shim) => {
        const entry = removing[shim.id];
        if (!entry || entry.finalizing || entry.at + REMOVE_UNDO_MS <= now) return [];
        return [{ id: shim.id, name: shim.name, hosts: [...(shim.spec.match?.hosts ?? [])], vault: isVaultShim(shim), until: entry.at + REMOVE_UNDO_MS }];
      });
      return { ok: true, mode: modeNow, shims: summaries, removing: undoable };
    }
    case 'shims.export': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      return { ok: true, file: await exportFile(db, shim, msg.withData === true), fileName: fileNameFor(shim.name) };
    }
    case 'shims.versions': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      const versions = (await db.versions.listForShim(shim.id)).map((v) => ({ version: v.version, at: v.at, reason: v.reason }));
      return { ok: true, versions };
    }
    case 'shims.restore':
      // A session holding the shim ends first, and its teardown is waited
      // for outside the write chain (its commit may be queued on it).
      await sessions.preempt(msg.id);
      return chained(msg.id, async (): Promise<WorkerAnswer> => {
        const shim = await db.getShim(msg.id);
        if (!shim) return { ok: false, error: 'No such shim.' };
        const current = specVersion(shim.spec);
        const snapshot = await db.versions.get(shim.id, msg.version);
        if (!snapshot) return { ok: false, error: 'No such version.' };
        // A restore is a forward change: the chosen spec comes back as the
        // next version (never the old number, so history stays a line). Its
        // rules' reviews and captures are cleared: whatever broke, this is
        // a different spec now, and its fingerprints are the snapshot's.
        // The current version's source is the spec as it stands (its
        // snapshot is refreshed only as it is revised away), amendments
        // and all.
        const source = msg.version === current ? shim.spec : snapshot.spec;
        const handlers = msg.version === current ? shim.handlers : snapshot.handlers;
        const next = { ...source, id: shim.id, version: current + 1 };
        if (!(await db.reviseSpec(shim.id, next, handlers, 'restore', current))) return { ok: false, error: 'The shim changed meanwhile; try again.' };
        for (const state of await db.ruleState.listForShim(shim.id)) {
          if (state.quarantine || state.capture) await db.ruleState.put({ ...state, quarantine: undefined, capture: undefined });
        }
        // A restore can add or drop a secret: the registrations follow
        // (a new vault world comes with the next load).
        await syncRegistrations();
        await refreshOpenTabs(patternsFor(shim));
        return { ok: true };
      });
    case 'settings.fields': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      return { ok: true, name: shim.name, fields: settingsPageFields(shim.spec, await db.settings.get(shim.id), await secretPresenceFor(shim)) };
    }
    case 'settings.set':
    case 'settings.clear': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      if (msg.type === 'settings.set') {
        const checked = checkSettingValue(shim.spec, msg.key, msg.value);
        if (!checked.ok) return { ok: false, error: checked.error };
        await db.settings.set(shim.id, msg.key, checked.value);
      } else {
        await db.settings.delete(shim.id, msg.key);
      }
      // A handler reads a setting when it runs: the open pages reboot the
      // shim (its settings digest moved), as the Shim browser re-applies it.
      await refreshOpenTabs(patternsFor(shim));
      return { ok: true };
    }
    case 'shims.setEnabled': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      await db.setEnabled(msg.id, msg.enabled);
      // Enabling a vault shim gives it a new registration and token; its world comes with the next load.
      if (msg.enabled && isVaultShim(shim)) requestVaultRotation([shim.id]);
      await syncRegistrations();
      await refreshOpenTabs(patternsFor(shim));
      return { ok: true };
    }
    case 'shims.reorder': {
      const ids = msg.ids;
      if (!Array.isArray(ids) || ids.length < 2 || ids.length > 1000 || !ids.every((id) => typeof id === 'string') || new Set(ids).size !== ids.length) {
        return { ok: false, error: 'A reorder names two or more shims, each once.' };
      }
      const moved = (await Promise.all(ids.map((id) => db.getShim(id)))).filter((x): x is InstalledShim => x !== null);
      if (!(await db.reorder(ids))) return { ok: false, error: 'One of those shims is gone. Open the list again.' };
      // The open pages take the new priorities: a shim whose priority moved boots again.
      await syncRegistrations();
      await refreshOpenTabs([...new Set(moved.flatMap((x) => patternsFor(x)))]);
      return { ok: true };
    }
    case 'shims.uninstall': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      await uninstall(db, shim);
      await takeRemoval(shim.id);
      return { ok: true };
    }
    case 'shims.remove': {
      const shim = await db.getShim(msg.id);
      if (!shim) return { ok: false, error: 'No such shim.' };
      await sessions.preempt(msg.id);
      const added = await changeRemovals((pending) => {
        if (pending[shim.id]) return false;
        pending[shim.id] = { at: Date.now(), wasEnabled: shim.enabled };
        return true;
      });
      if (added) {
        if (shim.enabled) {
          await db.setEnabled(shim.id, false);
          await syncRegistrations();
          await refreshOpenTabs(patternsFor(shim));
        }
      }
      void chrome.alarms.create(REMOVE_ALARM, { when: Date.now() + REMOVE_UNDO_MS + 1000 }).catch(() => undefined);
      return { ok: true };
    }
    case 'shims.undoRemove': {
      const pending = await undoRemoval(msg.id);
      const shim = await db.getShim(msg.id);
      if (!pending || !shim) return { ok: false, error: 'It was already removed.' };
      if (pending.wasEnabled) {
        await db.setEnabled(shim.id, true);
        if (isVaultShim(shim)) requestVaultRotation([shim.id]);
        await syncRegistrations();
        await refreshOpenTabs(patternsFor(shim));
      }
      return { ok: true };
    }
    case 'install.commit': {
      const { prepared, provenance } = msg;
      if (!prepared || prepared.ok !== true) return { ok: false, error: 'nothing prepared to install' };
      // The worker trusts only what it checks itself: the page's prepared
      // install gets its hosts checked and is re-preflighted against the
      // mode in force before it is written.
      const { patterns, problems } = matchPatternsForHosts(prepared.spec.match?.hosts ?? []);
      if (problems.length || patterns.length === 0) return { ok: false, error: `the shim's hosts cannot be registered: ${problems.join('; ') || 'none named'}` };
      const mode = modeNow;
      const pre = preflightSpec(prepared.spec, caps(mode));
      if (!pre.ok) return { ok: false, error: `the shim needs what this browser cannot run: ${pre.unsupported.map((u) => u.message).join('; ')}` };
      const id = mintShimId(crypto.randomUUID());
      const shim: Omit<InstalledShim, 'rank'> = {
        id,
        name: prepared.name,
        enabled: true,
        installedAt: Date.now(),
        provenance,
        mode,
        spec: { ...prepared.spec, id },
        handlers: prepared.handlers,
        envelope: prepared.envelope,
      };
      // The rank comes with the write, in one transaction, so two installs
      // in flight never share one.
      const rank = await db.addShim(shim);
      await db.versions.snapshot({ ...shim, rank }, 'install');
      await db.userData.restore(id, prepared.userData);
      // The grants bind to the shim as stored (the digest of what will run).
      const stored = await db.getShim(id);
      const unapproved = stored ? await approveAtInstall(stored, msg.approveGrants) : [];
      await syncRegistrations();
      await refreshOpenTabs(patterns);
      return unapproved.length ? { ok: true, id, unapproved } : { ok: true, id };
    }
    case 'bridge.status':
      await rememberedReady;
      return { ok: true, bridge: { enabled: await bridgeEnabled(), connected: bridgePort.connected(), error: bridgePort.lastError(), sessions: sessions.registry.list().length, allowedSites: consent.remembered().sort() } };
    case 'bridge.forget':
      await rememberedReady;
      consent.forget(msg.scope);
      return { ok: true };
    case 'sessions.list':
      return { ok: true, sessions: await sessionViews(db) };
    case 'sessions.stop': {
      const info = sessions.registry.get(msg.sessionId);
      if (!info) return { ok: false, error: 'That session already ended.' };
      const ended = await sessions.registry.end(msg.sessionId, 'stopped');
      return ended.ok ? { ok: true } : { ok: false, error: ended.detail ?? ended.error };
    }
    case 'bridge.setEnabled':
      await setBridgeEnabled(msg.enabled);
      return { ok: true };
    case 'attach.pending':
      return { ok: true, pending: consent.pending() };
    case 'attach.answer':
      return consent.answer(msg.id, msg.answer) ? { ok: true } : { ok: false, error: 'that request is no longer waiting' };
    default:
      return { ok: false, error: 'unknown message' };
  }
}

// --- the session hosts --------------------------------------------------------------
//
// A PageHost per tab a session drives (page-host.ts). Opened and driven from
// inside the worker (a session's registry, the bridge) and, in the
// conformance runner, through the handle below over the worker's own global.
// Previews' api.storage goes to the installed shim's rows when the preview's
// shim is installed, and to the host's own bucket otherwise.

// Holds are ordered: every hold nudge carries the next sequence number, a
// bundle answer carries the current one, and a runtime applies only what is
// newer than what it has, so a hold that crosses a bundle answer in flight
// is not undone by it. The sequence outlives this worker: a page's runtime
// keeps the last it saw across the worker idling out and starting again,
// so the next worker continues from where the last one was
// (chrome.storage.session, which lives as long as the browser session, as
// the pages do), seeded no lower than the clock in case that record is
// gone. A worker that still fell behind (the clock set back, the record
// gone) learns so from the runtime's ack, which says whether the nudge was
// applied; a stale one is no hold.
const HOLD_SEQ_KEY = 'holdSeq';
let holdSeq = 0;
const seedHoldSeq = async (): Promise<void> => {
  let stored = 0;
  try {
    const got = await chrome.storage.session.get(HOLD_SEQ_KEY);
    if (typeof got[HOLD_SEQ_KEY] === 'number') stored = got[HOLD_SEQ_KEY];
  } catch { /* no record */ }
  holdSeq = Math.max(holdSeq, stored, Date.now());
};
let holdSeqReady: Promise<void> = seedHoldSeq();
async function nextHoldSeq(): Promise<number> {
  await holdSeqReady;
  holdSeq += 1;
  void chrome.storage.session.set({ [HOLD_SEQ_KEY]: holdSeq }).catch(() => undefined);
  return holdSeq;
}
type RuntimeAck = Extract<FromRuntime, { type: 'ack' }>;
const pendingAcks = new Map<number, (port: chrome.runtime.Port, ack: RuntimeAck) => void>();
const NUDGE_ACK_MS = 2000;
// How long a nudge waits for a runtime's port when one is expected and
// none is connected: a runtime whose port the worker dropped (idled out)
// reconnects a second later, and gets its hold then.
const PORT_WAIT_MS = 3000;
const portWaiters = new Map<number, Array<(port: chrome.runtime.Port) => void>>();
function notifyPortWaiters(tabId: number, port: chrome.runtime.Port): void {
  for (const waiter of [...(portWaiters.get(tabId) ?? [])]) waiter(port);
}
/** The next port on `tabId` whose runtime `wanted` accepts, or null after `ms`. */
function waitForPort(tabId: number, ms: number, wanted: (record: RuntimeRecord) => boolean): Promise<chrome.runtime.Port | null> {
  return new Promise((resolve) => {
    const waiters = portWaiters.get(tabId) ?? [];
    const remove = (): void => {
      const list = portWaiters.get(tabId) ?? [];
      const i = list.indexOf(onPort);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) portWaiters.delete(tabId);
    };
    const settle = (port: chrome.runtime.Port | null): void => {
      clearTimeout(timer);
      remove();
      resolve(port);
    };
    const onPort = (port: chrome.runtime.Port): void => {
      const record = runtimePorts.get(port);
      if (record && wanted(record)) settle(port);
    };
    const timer = setTimeout(() => settle(null), ms);
    waiters.push(onPort);
    portWaiters.set(tabId, waiters);
  });
}

/**
 * Which runtime on a page a nudge about `shimId` is for: a vault shim's own
 * world, or the default world for every other shim (a preview's id
 * included). With no shim, every runtime there.
 */
async function nudgeTarget(shimId: string | undefined): Promise<(record: RuntimeRecord) => boolean> {
  if (shimId === undefined) return () => true;
  await vaultReady;
  const shim = shimId.includes(':') ? undefined : await (await store()).getShim(shimId);
  if (shim && isVaultShim(shim)) return (r) => r.principal.kind === 'vault' && r.principal.shimId === shim.id;
  return isDefaultRecord;
}

/** Does an installed shim run on the tab's page (so a committed runtime is there, port or no port)? */
async function runtimeExpected(tabId: number, wanted: (record: RuntimeRecord) => boolean): Promise<boolean> {
  let url: URL;
  try {
    const tab = await chrome.tabs.get(tabId);
    url = new URL(tab.url ?? '');
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const page = { hostname: url.hostname, port: url.port };
  const capabilities = caps(modeNow);
  for (const shim of await (await store()).listShims()) {
    // The tab's URL follows in-page navigation, so it can't say which shims
    // the document loaded with: a page-limited shim counts as running, and a
    // nudge that finds no runtime times out (a hold not taken), never "none there".
    if (!(await runsOn(shim, page, capabilities, ANY_PAGE))) continue;
    // The shim's runtime is the one wanted: its own world for a vault shim, the default world otherwise.
    const principal: Principal = isVaultShim(shim) ? { kind: 'vault', shimId: shim.id, generation: vaultGeneration(shim.id) ?? -1 } : DEFAULT_PRINCIPAL;
    if (wanted({ tabId, world: 'user-script', principal })) return true;
  }
  return false;
}

/**
 * A nudge to the page's committed runtime, over its port (both worlds) or
 * the isolated world's message. Answers what became of it: `acked` by a
 * runtime, `no-runtime` when none is there to, `timed-out` when one may be
 * there but did not answer in time, which the host treats as a hold not
 * taken: a session is never held up by a page that does not answer, and
 * never previews beside a twin it is not sure is down.
 *
 * "None is there" is the registry's word, not the channel's: a user-script
 * runtime has no message listener and may be between ports (the worker
 * idled out and woke, the runtime reconnects a second later) with its
 * committed rules still running. So when an installed shim runs on the
 * page, a nudge with no port waits for one, and a message no runtime
 * answers is uncertainty, not absence.
 */
async function nudgeTab(
  tabId: number, msg: Extract<ToRuntime, { seq?: number }>, accepts: (ack: RuntimeAck, record: RuntimeRecord | undefined) => boolean = (ack) => ack.applied, shimId?: string,
): Promise<NudgeOutcome> {
  const seq = await nextHoldSeq();
  const stamped: ToRuntime = { ...msg, seq };
  // A hold is about one shim, and goes to the runtime that runs it; the end of a session to every runtime on the page.
  const wanted = await nudgeTarget(msg.type === 'hold' ? msg.patchId : shimId);
  let ports = [...runtimePorts].filter(([, r]) => r.tabId === tabId && wanted(r)).map(([port]) => port);
  const expected = ports.length > 0 || await runtimeExpected(tabId, wanted);
  if (!ports.length && expected) {
    const port = await waitForPort(tabId, PORT_WAIT_MS, wanted);
    if (port) ports = [port];
  }
  return new Promise((resolve) => {
    let done = false;
    const settle = (outcome: NudgeOutcome): void => {
      if (done) return;
      done = true;
      pendingAcks.delete(seq);
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => settle('timed-out'), NUDGE_ACK_MS);
    // Acked once every port it went to has acked it, each on its own port. A
    // runtime that ignored the nudge as older than what it has answered too,
    // and that is no hold.
    const waiting = new Set(ports);
    pendingAcks.set(seq, (port, ack) => {
      if (!waiting.has(port)) return;
      if (!accepts(ack, runtimePorts.get(port))) { settle('timed-out'); return; }
      waiting.delete(port);
      if (!waiting.size) settle('acked');
    });
    if (ports.length) {
      for (const port of ports) post(port, stamped);
      return;
    }
    // No port: an isolated-world runtime of the default world, if one is there, answers the message.
    if (!wanted({ tabId, world: 'isolated', principal: DEFAULT_PRINCIPAL })) { settle(expected ? 'timed-out' : 'no-runtime'); return; }
    chrome.tabs.sendMessage(tabId, stamped).then(() => settle('acked'), () => settle(expected ? 'timed-out' : 'no-runtime'));
  });
}


/**
 * What a shim's api.fetch may read through the extension's access (fetch.ts
 * fetchReach): the worker skips CORS on every site the extension holds, so a
 * shim reads its own sites (it runs there already) but never another shim's,
 * and what a fetch reaches does not depend on what else is installed.
 */
function fetchReachFor(hosts: readonly unknown[] | undefined): (url: URL) => Promise<string | null> {
  return fetchReach(hosts, (pattern) => chrome.permissions.contains({ origins: [pattern] }), grantOnly);
}

/** Is `host` held only for a credential grant (credential-access.ts)? */
async function grantOnly(host: string): Promise<boolean> {
  return grantOnlyHost(host, await (await store()).listShims(), await (await vaultStore()).grants.list());
}

/** A plain api.fetch's bounds for a shim whose own sites are `hosts`. */
function brokerDepsFor(hosts: readonly unknown[] | undefined): FetchBrokerDeps {
  return { mayRead: fetchReachFor(hosts), corsOnly: corsOnlyReach(hosts, grantOnly), corsOrigin: self.location.origin };
}

/**
 * The installed shim a preview's call is about, when that shim runs on the
 * page's origin (enabled, hosts cover it, granted), else null: a preview of a
 * shim installed for another site reads nothing of it, storage or settings.
 */
async function installedRunsOn(db: ShimStore, scope: SessionStorageScope): Promise<InstalledShim | null> {
  await vaultReady;
  if (scope.patchId === '' || scope.patchId.includes(':')) return null;
  const shim = await db.getShim(scope.patchId);
  if (!shim) return null;
  let page: { hostname: string; port: string };
  try {
    const u = new URL(scope.origin);
    page = { hostname: u.hostname, port: u.port };
  } catch {
    return null;
  }
  return (await runsOn(shim, page, sessionCapabilities(vaultOn()), ANY_PAGE)) ? shim : null;
}

/**
 * The installed shim whose saved state a preview may read and write: never a
 * vault shim, whose state answers only its own world's token. A vault shim's
 * previews use the session's scratch bucket and read no stored setting.
 */
async function installedStateFor(db: ShimStore, scope: SessionStorageScope): Promise<InstalledShim | null> {
  const shim = await installedRunsOn(db, scope);
  return shim && !isVaultShim(shim) ? shim : null;
}

/**
 * Previews' api.settings and api.fetch. Settings resolve the session's
 * working declaration (a field just declared reads its default) against the
 * installed shim's values; fetch is the broker installed shims use.
 */
function sessionHandlerApiFor(db: ShimStore): SessionHandlerApi {
  return {
    async settings(scope) {
      const shim = await installedRunsOn(db, scope);
      const declarer = sessions.workingSpec(scope.patchId) ?? shim?.spec ?? null;
      const values = (await installedStateFor(db, scope)) ? await db.settings.get(shim?.id ?? '') : {};
      return settingsTransport(declarer, values);
    },
    async fetch(scope, url, opts) {
      // A preview never sends a secret.
      if (typeof opts === 'object' && opts !== null && (opts as { secrets?: unknown }).secrets !== undefined) {
        return { ok: false, error: SECRETS_NOT_AVAILABLE_IN_SESSION };
      }
      // The preview's own sites (the working declaration's), only while that
      // shim runs on the preview's page, the gate storage and settings use;
      // otherwise no site is its own, and CORS decides everywhere else.
      const shim = await installedRunsOn(db, scope);
      const hosts = shim ? (sessions.workingSpec(scope.patchId) ?? shim.spec).match?.hosts : [];
      return brokerFetch(url, opts, brokerDepsFor(hosts));
    },
  };
}

function sessionStorageFor(db: ShimStore, bucket: Map<string, Map<string, unknown>>): SessionStorage {
  const own = (scope: SessionStorageScope): Map<string, unknown> => {
    const id = `${scope.origin}\n${scope.patchId}`;
    let b = bucket.get(id);
    if (!b) {
      b = new Map();
      bucket.set(id, b);
    }
    return b;
  };
  const installed = async (scope: SessionStorageScope): Promise<boolean> => (await installedStateFor(db, scope)) !== null;
  const asScope = (scope: SessionStorageScope) => ({ shimId: scope.patchId, origin: scope.origin });
  return {
    async get(scope, key) {
      if (await installed(scope)) return db.userData.get(asScope(scope), key);
      const v = own(scope).get(key);
      return v === undefined ? null : v;
    },
    async set(scope, key, value) {
      if (await installed(scope)) return db.userData.set(asScope(scope), key, value);
      const stored: unknown = JSON.parse(JSON.stringify(value) ?? 'null');
      own(scope).set(key, stored);
      return stored;
    },
    async delete(scope, key) {
      if (await installed(scope)) return db.userData.delete(asScope(scope), key);
      return own(scope).delete(key);
    },
    async list(scope) {
      if (await installed(scope)) return db.userData.list(asScope(scope));
      const out: Record<string, unknown> = {};
      for (const [k, v] of own(scope)) Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
      return out;
    },
  };
}

let engineBundleText: Promise<string> | null = null;
function engineBundle(): Promise<string> {
  engineBundleText ??= fetch(chrome.runtime.getURL(RUNTIME_FILES[0] ?? 'shim-core.page.js')).then((r) => r.text());
  return engineBundleText;
}

interface OpenHost {
  host: ExtensionPageHost;
  events: PageRuntimeEvent[];
  console: PageConsoleMessage[];
  popups: string[];
  offs: Array<() => void>;
}
const openHosts = new Map<string, OpenHost>();
let hostSeq = 0;
/** The open host on a tab, if any (one per tab: the debugger attaches once). */
function hostOnTab(tabId: number): ExtensionPageHost | undefined {
  for (const { host } of openHosts.values()) if (host.tabId === tabId && !host.isClosed()) return host;
  return undefined;
}

/** Opens a PageHost on `tabId`; answers its handle. */
/**
 * Opens a PageHost on the tab under a session lease (credential-lease.ts):
 * persisted before the host attaches, released when it closes, the
 * documents it could touch refused a secret for good.
 */
async function leasedPageHost(tabId: number, opts?: { worldId: string }): Promise<ExtensionPageHost> {
  let owner: number;
  try {
    owner = await leases.hold(tabId, () => topDocumentId(tabId));
  } catch (err) {
    const failed = (err as { owner?: unknown }).owner;
    if (typeof failed === 'number') await leases.release(tabId, failed);
    throw new Error('could not record the session on this tab; try again', { cause: err });
  }
  try {
    const db = await store();
    const host = await openPageHost(tabId, {
      engineBundle, storage: sessionStorageFor(db, new Map()), handlerApi: sessionHandlerApiFor(db), nudge: nudgeTab, capabilities: sessionCapabilities(vaultOn()),
    }, opts);
    host.onClosed(() => { void leases.release(tabId, owner); });
    return host;
  } catch (err) {
    // Only this acquisition's own hold goes: a rival that attached first keeps the tab held.
    await leases.release(tabId, owner);
    throw err;
  }
}

async function openHost(tabId: number): Promise<string> {
  if (hostOnTab(tabId)) throw new Error('a session already holds this tab');
  const host = await leasedPageHost(tabId);
  const id = `host-${++hostSeq}`;
  const entry: OpenHost = { host, events: [], console: [], popups: [], offs: [] };
  entry.offs.push(host.onRuntimeEvent((e) => { entry.events.push(e); }));
  entry.offs.push(host.onConsole((m) => { entry.console.push(m); }));
  openHosts.set(id, entry);
  return id;
}

async function closeHost(id: string): Promise<boolean> {
  const entry = openHosts.get(id);
  if (!entry) return false;
  openHosts.delete(id);
  for (const off of entry.offs) off();
  await entry.host.close();
  return true;
}

/**
 * The worker's handle on its session hosts, for a driver outside the worker
 * (the conformance runner, over the worker's global): open, call a member
 * by name, drain what the page reported since the last drain, close. Test
 * builds only: it answers consent cards and attaches the debugger, so nothing
 * but the assignment below may name it, and a shipped worker holds none of it
 * (store-build-harness).
 */
const pageHosts = {
  open: openHost,
  close: closeHost,
  drain(id: string): { url: string; closed: boolean; navigations: number; events: PageRuntimeEvent[]; console: PageConsoleMessage[]; popups: string[] } | null {
    const entry = openHosts.get(id);
    if (!entry) return null;
    const out = { url: entry.host.url(), closed: entry.host.isClosed(), navigations: entry.host.navigationCount?.() ?? 0, events: entry.events, console: entry.console, popups: entry.popups };
    entry.events = [];
    entry.console = [];
    entry.popups = [];
    return out;
  },
  /**
   * For the harnesses: the hold sequence as a worker that starts with no
   * record of it would seed it (`forgetHoldSeq`), or set to a value the
   * pages are past (`forceHoldSeq`), since a real restart of the worker
   * cannot be driven under Playwright (its own attachment keeps the
   * worker alive).
   */
  async forgetHoldSeq(): Promise<number> {
    await chrome.storage.session.remove(HOLD_SEQ_KEY).catch(() => undefined);
    holdSeq = 0;
    holdSeqReady = seedHoldSeq();
    await holdSeqReady;
    return holdSeq;
  },
  forceHoldSeq(seq: number): void {
    holdSeq = seq;
  },
  /**
   * For the harnesses: drop the tab's runtime ports the way the worker
   * idling out does (the runtime reconnects a second later, its committed
   * rules running meanwhile). Answers how many it dropped.
   */
  dropRuntimePorts(tabId: number): number {
    let n = 0;
    for (const [port, r] of [...runtimePorts]) {
      if (r.tabId !== tabId) continue;
      runtimePorts.delete(port);
      try { port.disconnect(); } catch { /* already gone */ }
      n++;
    }
    return n;
  },
  /** Watch popups (closed on creation and reported in `drain`) or stop. */
  watchPopups(id: string, on: boolean): boolean {
    const entry = openHosts.get(id);
    if (!entry) return false;
    if (on && !entry.offs.some((f) => f.name === 'popups')) {
      const off = entry.host.onPopup?.((url) => { entry.popups.push(url); });
      if (off) {
        const named = Object.defineProperty(() => off(), 'name', { value: 'popups' }) as () => void;
        entry.offs.push(named);
      }
    } else if (!on) {
      const i = entry.offs.findIndex((f) => f.name === 'popups');
      if (i >= 0) {
        entry.offs[i]?.();
        entry.offs.splice(i, 1);
      }
    }
    return true;
  },
  /**
   * For the harnesses: give these installed shims a world of their own, as
   * if each declared a secret (no secret is installable on Chrome yet).
   * Still preflighted against the mode like every shim; the registrations
   * sync before this answers.
   */
  async setVaultTestWorlds(ids: string[]): Promise<void> {
    await vaultReady;
    const next = new Set(ids);
    const changed = [...new Set([...next, ...vaultTestWorlds])].filter((id) => next.has(id) !== vaultTestWorlds.has(id));
    vaultTestWorlds = next;
    await (await store()).prefs.set(VAULT_TEST_KEY, [...next]);
    requestVaultRotation(changed);
    await syncRegistrations();
    await refreshOpenTabs([]);
  },
  /**
   * For the harnesses: turn the vault on in this worker (secret settings with
   * `use` then install, as with VAULT_ENABLED), or off again (vault shims
   * then stop, as in a build without it).
   */
  async setVaultForTests(on: boolean): Promise<void> {
    await vaultReady;
    vaultForTests = on;
    await (await store()).prefs.set(VAULT_ON_TEST_KEY, on);
    await syncRegistrations();
    await refreshOpenTabs([]);
  },
  /** For the harnesses: the lease's answer for a tab's top document now. */
  async leaseAllowsTop(tabId: number): Promise<boolean> {
    await leases.ready;
    return leases.allows(tabId, await topDocumentId(tabId));
  },
  /** For the harnesses: the onInstalled reasons this worker saw. */
  installEvents: (): string[] => [...installEvents],
  /** For the harnesses: the vault's generation and whether it holds a key now. */
  vaultKeeper: (): { generation: number; current: boolean } => ({ generation: vault.generation(), current: vault.isCurrent(vault.generation()) }),
  /** For the harnesses: the vault registrations as the worker holds them (generations and refusals; never a token). */
  async vaultState(): Promise<{ phase: string; generations: Record<string, number>; refused: Record<string, string[]>; scripts: string[] }> {
    await vaultReady;
    const records = vaultState?.records ?? {};
    const generations: Record<string, number> = {};
    for (const [id, r] of Object.entries(records)) generations[id] = r.generation;
    const scripts = (await chrome.userScripts.getScripts()).map((x) => x.id).filter((id) => id.startsWith(VAULT_SCRIPT_PREFIX));
    return { phase: vaultState?.phase ?? 'none', generations, refused: { ...(vaultState?.refused ?? {}) }, scripts };
  },
  /** For the harnesses: rotate tokens (the grant-change and enable path) and sync. */
  async rotateVault(ids: string[] | 'all'): Promise<void> {
    requestVaultRotation(ids);
    await syncRegistrations();
    await refreshOpenTabs([]);
  },
  /**
   * For the harnesses: the state a worker that died mid-reconcile leaves (the
   * phase persisted as running, the registrations still in Chrome), loaded
   * as the next worker would load it. `recover` then syncs as that worker's boot does.
   */
  async interruptVault(): Promise<void> {
    await vaultReady;
    const state: VaultState = { ...(vaultState ?? emptyVaultState()), phase: 'running' };
    await (await store()).prefs.set(VAULT_STATE_KEY, state);
    await loadVault();
  },
  async recoverVault(): Promise<void> {
    await syncRegistrations();
    await refreshOpenTabs([]);
  },
  /** For the harnesses: the attach card's answer, and the bridge's switch, without the pages. */
  answerCard: (id: string, answer: ConsentAnswer): boolean => consent.answer(id, answer),
  pendingCards: (): PendingConsent[] => consent.pending(),
  sessions: () => sessions.registry.list(),
  setBridge: (enabled: boolean): Promise<void> => setBridgeEnabled(enabled),
  async call(id: string, method: string, args: unknown[]): Promise<unknown> {
    const entry = openHosts.get(id);
    if (!entry) throw new Error(`no such host: ${id}`);
    const h = entry.host;
    switch (method) {
      case 'url': return h.url();
      case 'isClosed': return h.isClosed();
      case 'capabilities': return h.capabilities;
      case 'evaluate': return h.evaluate(String(args[0]), args[1] as PageWorld);
      case 'screenshot': return h.screenshot(args[0] as ScreenshotOptions | undefined);
      case 'applyPreview': h.applyPreview(args[0] as PreviewRule); return undefined;
      case 'removePreview': h.removePreview(String(args[0])); return undefined;
      case 'reload': h.reload(typeof args[0] === 'string' ? args[0] : undefined); return undefined;
      case 'waitForLoad': return h.waitForLoad(args[0] as LoadWaitOptions);
      case 'input': return h.input?.(args[0] as PageInputCommand[], () => true);
      case 'documentToken': return h.documentToken();
      case 'navigationCount': return h.navigationCount?.();
      case 'heldFor': return h.heldFor(String(args[0]));
      case 'heldAll': return h.heldAll();
      default: throw new Error(`unknown host member: ${method}`);
    }
  },
};
if (SHIM_EXTENSION_TEST_BUILD) (globalThis as unknown as { shimPageHosts: typeof pageHosts }).shimPageHosts = pageHosts;

// --- sessions and the bridge ----------------------------------------------------
//
// The session registry runs here (sessions.ts), the routes an MCP client
// drives are answered here (control.ts), and both reach the worker only
// through the native messaging port to `shim bridge` (bridge-port.ts),
// held while the popup's "let coding agents author here" is on. Every session
// pends on the attach card (attach-consent.ts, attach.html) before it
// opens; nothing on a route answers a card.

const BRIDGE_PREF = 'bridge';
const BRIDGE_ALARM = 'bridge-backstop';
const REMEMBERED_KEY = 'attachRemembered';
const OPEN_TAB_TIMEOUT_MS = 30_000;

/**
 * The URL the tab's top document loaded at, from a runtime port that
 * document opened; null when Chrome can't name the document or no port of
 * it is known.
 */
async function tabDocumentUrl(tabId: number): Promise<UrlParts | null> {
  const doc = await topDocumentId(tabId);
  if (doc === undefined) return null;
  for (const r of runtimePorts.values()) if (r.tabId === tabId && r.documentId === doc && r.url) return r.url;
  return null;
}

async function syncTabForVersion(tabId: number, shimId: string, version: number): Promise<SyncOutcome> {
  // Each answer is judged by the port it came on (path-scope.ts syncVerdict):
  // a document the shim's paths leave out rightly runs no version of it, so
  // the commit lands on the covered pages; any other runs the new version.
  const shim = await (await store()).getShim(shimId);
  let outside = false;
  const outcome = await nudgeTab(tabId, { type: 'sync' }, (ack, record) => {
    const verdict = syncVerdict(shim?.spec ?? {}, shimId, version, ack, record);
    if (verdict === 'outside') outside = true;
    return verdict !== 'pending';
  }, shimId);
  return outcome === 'acked' && outside ? 'out-of-scope' : outcome;
}

const sessions = createSessions({
  store,
  mode: () => modeNow,
  vault: () => vaultOn(),
  chained,
  syncTab: syncTabForVersion,
  // A commit can add or drop a secret: the registrations follow (a new
  // vault world comes with the next load), then the open pages look again.
  refreshTabs: async (shim) => {
    await syncRegistrations();
    await refreshOpenTabs(patternsFor(shim));
  },
  removeDraft: async (shimId) => {
    const db = await store();
    const shim = await db.getShim(shimId);
    if (!shim || !shim.sessionDraft) return;
    await db.deleteShim(shimId);
    await syncRegistrations();
    await refreshOpenTabs(patternsFor(shim));
    await releaseUnusedAccess(patternsFor(shim));
  },
});

const consent = createConsentGate();
// "Allow this host until Chrome restarts" outlives the worker: mirrored to
// session storage, which lives as long as the browser session.
const rememberedReady = (async () => {
  try {
    const got = await chrome.storage.session.get(REMEMBERED_KEY);
    const list = got[REMEMBERED_KEY];
    if (Array.isArray(list)) consent.remember(list.filter((s): s is string => typeof s === 'string'));
  } catch { /* nothing remembered */ }
})();
// The attach card is a small window of the extension's own page (attach-window.ts).
const CARD_WINDOW_KEY = 'attachCardWindow';
const attachWindow = createAttachWindow({
  open: async () => (await chrome.windows.create({ url: chrome.runtime.getURL('attach.html'), type: 'popup', width: 440, height: 560, focused: true }))?.id ?? null,
  check: (id) => chrome.windows.get(id),
  close: (id) => chrome.windows.remove(id),
  load: async () => (await chrome.storage.session.get(CARD_WINDOW_KEY))[CARD_WINDOW_KEY],
  save: (id) => (id === null ? chrome.storage.session.remove(CARD_WINDOW_KEY) : chrome.storage.session.set({ [CARD_WINDOW_KEY]: id })),
  waiting: () => consent.pending().length,
  log: (message, err) => console.error(message, err),
});
chrome.windows.onRemoved.addListener((id) => { attachWindow.removed(id); });
// A card the last worker left open: its requests died with that worker.
attachWindow.sync(consent.pending().length);
consent.onChange((pending) => {
  void chrome.storage.session.set({ [REMEMBERED_KEY]: consent.remembered() }).catch(() => undefined);
  attachWindow.sync(pending.length);
});

const hostPattern = (hostname: string, port: string): string => `*://${hostname}${port ? `:${port}` : ''}/*`;


/** The lasting-grant check the agent's tab list goes through (held-tabs.ts). */
const holdsForGood = (origins: string[]): Promise<boolean> => chrome.permissions.contains({ origins });

// The origin patterns a session on `tab` needs for its shim: the shim's
// own (an installed one) or the tab's host (a new one).
async function patternsNeeded(req: AttachRequest, tab: TabInfo): Promise<{ patterns: string[]; shim: InstalledShim | null; error?: string; detail?: string }> {
  const db = await store();
  const u = new URL(tab.url);
  // A Chrome host permission carries no port, so a new shim is granted its
  // host for every port; its match.hosts keeps the port (createShim).
  if (req.create !== null) return { patterns: [hostPattern(u.hostname, '')], shim: null };
  const shim = await db.getShim(req.artifactId);
  // A removal waiting on its Undo is gone as far as an agent is concerned.
  if (!shim || (await pendingRemovals())[shim.id]) return { patterns: [], shim: null, error: 'unknown-artifact', detail: `no shim "${req.artifactId}" is installed` };
  if (!hostMatches(shim.spec.match?.hosts, u.hostname, u.port || undefined)) {
    return { patterns: [], shim, error: 'invalid-target', detail: `"${shim.name}" does not run on ${u.host}` };
  }
  return { patterns: patternsFor(shim), shim };
}

async function missingOf(patterns: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of patterns) if (!(await chrome.permissions.contains({ origins: [p] }))) out.push(p);
  return out;
}

// What each open still had to acquire when its card was shown.
const missingAtResolve = new WeakMap<AttachRequest, string[]>();

// Every route open runs under the bridge generation's scope: turning the
// bridge off aborts them all before the shutdown waits.
let openScope = new AbortController();

function withScope(signal: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  if (signal.aborted || openScope.signal.aborted) controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  openScope.signal.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

function waitForTabLoad(tabId: number, signal: AbortSignal): Promise<'finished' | 'failed' | 'timed-out' | 'aborted'> {
  return new Promise((resolve) => {
    const settle = (outcome: 'finished' | 'failed' | 'timed-out' | 'aborted'): void => {
      clearTimeout(timer);
      chrome.webNavigation.onCompleted.removeListener(onCompleted);
      chrome.webNavigation.onErrorOccurred.removeListener(onError);
      signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const onCompleted = (d: chrome.webNavigation.WebNavigationFramedCallbackDetails): void => { if (d.tabId === tabId && d.frameId === 0) settle('finished'); };
    const onError = (d: chrome.webNavigation.WebNavigationFramedErrorCallbackDetails): void => { if (d.tabId === tabId && d.frameId === 0) settle('failed'); };
    const onAbort = (): void => settle('aborted');
    const timer = setTimeout(() => settle('timed-out'), OPEN_TAB_TIMEOUT_MS);
    chrome.webNavigation.onCompleted.addListener(onCompleted);
    chrome.webNavigation.onErrorOccurred.addListener(onError);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

const controlDeps: ControlDeps = {
  status: () => ({
    app: 'shim-for-chrome', host: 'chrome-extension', version: SHIM_EXTENSION_VERSION, enabled: true, mode: modeNow,
    sessions: sessions.registry.list().map((x) => ({ sessionId: x.sessionId, shimId: x.artifactId, revision: x.revision, state: x.state })),
  }),
  tabs: async () => heldTabs(await chrome.tabs.query({}), holdsForGood),
  async tab(tabId) {
    try { return await heldTabInfo(await chrome.tabs.get(tabId), holdsForGood); } catch { return null; }
  },
  async shimsOn(tab) {
    const db = await store();
    let u: URL;
    try { u = new URL(tab.url); } catch { return []; }
    const out: Array<{ id: string; name: string; enabled: boolean; connect: 'asks' | 'allowed' }> = [];
    const removing = await pendingRemovals();
    for (const shim of await db.listShims()) {
      if (removing[shim.id]) continue;
      if (!hostMatches(shim.spec.match?.hosts, u.hostname, u.port || undefined)) continue;
      out.push({ id: shim.id, name: shim.name, enabled: shim.enabled, connect: consent.isRemembered(u.hostname) ? 'allowed' : 'asks' });
    }
    return out;
  },
  sessions: sessions.registry,
  consent: {
    async request(subject, signal) {
      await rememberedReady;
      return consent.request(subject, signal);
    },
  },
  async resolveAttach(req, tab) {
    const u = new URL(tab.url);
    const needed = await patternsNeeded(req, tab);
    if (needed.error) return { ok: false, error: needed.error, ...(needed.detail ? { detail: needed.detail } : {}) };
    const missing = await missingOf(needed.patterns);
    // What the card may acquire: the first resolve's view, never the one
    // after the answer (by then nothing is missing).
    if (!missingAtResolve.has(req)) missingAtResolve.set(req, missing);
    return {
      ok: true,
      tab,
      subject: {
        agent: req.agent, intent: req.intent,
        shimId: needed.shim?.id ?? '', shimName: needed.shim?.name ?? req.create?.name ?? '',
        scope: u.hostname, tabId: tab.tabId >= 0 ? tab.tabId : null, url: tab.url, title: tab.title, missingOrigins: missing,
      },
    };
  },
  async acquiredOrigins(req) {
    const missing = missingAtResolve.get(req) ?? [];
    const now: string[] = [];
    for (const p of missing) if (await chrome.permissions.contains({ origins: [p] })) now.push(p);
    return now;
  },
  async releaseOrigins(origins) {
    await releaseUnusedAccess(origins);
  },
  async createShim(req, tab, draftId) {
    const db = await store();
    const u = new URL(tab.url);
    const id = mintShimId(crypto.randomUUID());
    // Chrome match patterns carry no port anywhere (permission, content
    // script, permissions.contains), so a new shim matches the host for
    // every port. On a dev server that is any port of localhost; the user
    // can narrow it in the Shim browser.
    const { patterns, problems } = matchPatternsForHosts([u.hostname]);
    if (problems.length || !patterns.length) return { ok: false, error: 'invalid-target', detail: `the tab's host cannot be registered: ${problems.join('; ')}` };
    const shim: Omit<InstalledShim, 'rank'> = {
      id, name: req.create?.name ?? 'New shim', enabled: true, installedAt: Date.now(),
      provenance: { source: 'session' },
      mode: modeNow, spec: { id, version: 1, match: { hosts: [u.hostname] }, rules: [] }, handlers: {}, envelope: {},
      sessionDraft: { sessionId: draftId, at: Date.now() },
    };
    await db.addShim(shim);
    await syncRegistrations();
    return { ok: true, artifactId: id };
  },
  async discardShim(artifactId) {
    const db = await store();
    const shim = await db.getShim(artifactId);
    if (!shim) return;
    await db.deleteShim(artifactId);
    await syncRegistrations();
    await refreshOpenTabs(patternsFor(shim));
    await releaseUnusedAccess(patternsFor(shim));
  },
  async targetFor(tab, artifactId) {
    const db = await store();
    const shim = await db.getShim(artifactId);
    if (!shim || (await pendingRemovals())[shim.id]) return { ok: false, error: 'unknown-artifact', detail: `no shim "${artifactId}"` };
    if (hostOnTab(tab.tabId)) return { ok: false, error: 'artifact-busy', detail: 'a session already holds this tab' };
    const worldId = crypto.randomUUID();
    const host = await leasedPageHost(tab.tabId, { worldId });
    const id = `host-${++hostSeq}`;
    const entry: OpenHost = { host, events: [], console: [], popups: [], offs: [] };
    openHosts.set(id, entry);
    // The host over (Chrome's bar, the tab gone): its session ends at once.
    entry.offs.push(host.onClosed(() => {
      if (sessionTabs.get(artifactId)?.tabId === tab.tabId) sessionTabs.delete(artifactId);
      const s = sessions.registry.sessionFor('shim', artifactId);
      if (s) void sessions.registry.end(s.sessionId, 'ended');
    }));
    const u = new URL(tab.url);
    sessionTabs.set(artifactId, { tabId: tab.tabId, hostname: u.hostname, at: Date.now() });
    const page = { hostname: u.hostname, port: u.port };
    // A page-limited shim is judged on the URL the tab's document loaded at,
    // as its runtime was (the address bar follows in-page navigation). When
    // no runtime of that document is known, whether it runs is not known.
    const docUrl = hasPaths(shim.spec) ? await tabDocumentUrl(tab.tabId) : null;
    const scope: PageScope = !hasPaths(shim.spec) ? 'any' : docUrl === null ? 'unknown' : pathsCover(shim.spec, docUrl) ? 'covered' : 'excluded';
    const committedDown = committedDownNote(shim.name, {
      enabled: shim.enabled,
      runnable: await runsOn({ ...shim, enabled: true }, page, caps(modeNow), ANY_PAGE),
      scope,
      mode: modeNow,
    });
    const target: ExtensionSessionTarget = {
      page: { host, close: () => closeHost(id).then(() => undefined) },
      source: { shimId: shim.id, name: shim.name, spec: shim.spec, handlers: shim.handlers, envelope: shim.envelope, created: shim.sessionDraft !== undefined },
      committedDown,
    };
    // The disposer the route calls when the open does not take over the host
    // (a lease busy before begin, a throw): closes it and drops its entry.
    return { ok: true, target, dispose: () => closeHost(id).then(() => undefined) };
  },
  async openTab(url, signal) {
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.create({ url, active: true });
    } catch (e) {
      return { ok: false, error: 'page-load-failed', detail: `could not open a tab: ${e instanceof Error ? e.message : String(e)}`, tabId: null };
    }
    const tabId = tab.id ?? null;
    if (tabId === null) return { ok: false, error: 'page-load-failed', detail: 'the tab has no id', tabId: null };
    const outcome = await waitForTabLoad(tabId, signal);
    if (outcome !== 'finished') return { ok: false, error: 'page-load-failed', detail: `the page did not finish loading (${outcome})`, tabId };
    const info = tabInfoOf(await chrome.tabs.get(tabId));
    if (!info) return { ok: false, error: 'page-load-failed', detail: 'the page is not on a site this extension may see', tabId };
    return { ok: true, tab: info };
  },
  closeTab: (tabId) => chrome.tabs.remove(tabId).catch(() => undefined),
  takeNotes: (sessionId) => sessions.takeNotes(sessionId),
  newDraftId: () => crypto.randomUUID(),
};

// Everything a bridge generation holds, ended in order: no new opens, the
// ones in flight aborted and waited for, every session ended, every
// remembered consent forgotten.
async function shutdownSessions(): Promise<void> {
  openScope.abort();
  openScope = new AbortController();
  await sessions.registry.settleOpens();
  await Promise.all(sessions.registry.list().map((x) => sessions.registry.end(x.sessionId, 'ended')));
  consent.reset();
  await chrome.storage.session.remove(REMEMBERED_KEY).catch(() => undefined);
}

function nativePort(name: string): PortLike {
  const port = chrome.runtime.connectNative(name);
  return {
    postMessage: (m) => port.postMessage(m),
    disconnect: () => port.disconnect(),
    onMessage: { addListener: (cb) => port.onMessage.addListener((m: unknown) => cb(m)) },
    onDisconnect: { addListener: (cb) => port.onDisconnect.addListener(() => cb()) },
    lastError: () => chrome.runtime.lastError?.message ?? null,
  };
}

const bridgePort = createBridgePort({
  connect: nativePort,
  handle: (req, signal) => routeControlRequest(controlDeps, { method: req.method, url: req.url, body: req.body, signal: withScope(signal) }),
  shutdown: () => shutdownSessions(),
  version: SHIM_EXTENSION_VERSION,
  log: (line) => console.log(line),
  backstop: {
    start: () => { void chrome.alarms.create(BRIDGE_ALARM, { periodInMinutes: BACKSTOP_MINUTES }).catch(() => undefined); },
    stop: () => { void chrome.alarms.clear(BRIDGE_ALARM).catch(() => undefined); },
  },
});

async function bridgeEnabled(): Promise<boolean> {
  return (await (await store()).prefs.get(BRIDGE_PREF)) === true;
}

async function setBridgeEnabled(enabled: boolean): Promise<void> {
  await (await store()).prefs.set(BRIDGE_PREF, enabled);
  if (enabled) bridgePort.enable();
  else await bridgePort.disable();
}

// On while the setting is on, from every worker boot.
void bridgeEnabled().then((on) => { if (on) bridgePort.enable(); });

// The tick that started this worker has already done its work by the boot
// above; this one is for a worker still running. An alarm with the setting off
// is one a dying worker left behind.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== BRIDGE_ALARM) return;
  void bridgeEnabled().then((on) => {
    if (on) bridgePort.retry();
    else void chrome.alarms.clear(BRIDGE_ALARM).catch(() => undefined);
  });
});

type MessageListener = (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (answer: WorkerAnswer) => void) => boolean;

// The event a message arrives on names the world it came from, which no
// message body can claim: onMessage serves the isolated world (and the
// extension's own pages), onUserScriptMessage the user-script world.
function listenerFor(world: RuntimeWorld): MessageListener {
  return (msg, sender, sendResponse) => {
    if (!isToWorker(msg)) return false;
    // The token comes off first: what is narrowed, answered and logged below never carries it.
    const { auth, rest } = splitAuth(msg);
    const from = senderContext(sender, chrome.runtime.id, chrome.runtime.getURL(''));
    principalFor(world, auth).then((principal) => {
      if (!principal) return { ok: false, error: STALE_TOKEN } satisfies WorkerAnswer;
      return handle(rest as ToWorker, from, world, principal);
    }).then(sendResponse, (err: unknown) => {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    });
    return true;
  };
}

chrome.runtime.onMessage.addListener(listenerFor('isolated'));
const onUserScriptMessage = (chrome.runtime as { onUserScriptMessage?: chrome.events.Event<MessageListener> }).onUserScriptMessage;
if (onUserScriptMessage) onUserScriptMessage.addListener(listenerFor('user-script'));

export { scriptIdFor } from './registration';
