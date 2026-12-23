// The messages between the extension's parts: the page runtime, the popup
// and the settings page send; the service worker answers. Every answer is
// `{ ok: true, … }` or `{ ok: false, error }`, and the worker never acts on
// a message it cannot narrow. A message names no page of its own: the
// worker takes the sender's host and origin from the sender Chrome attaches
// (sender.ts), and answers each type only to the kind of sender it expects.
//
// A runtime in an authenticated private user-script world sends the same
// messages with its token; they arrive on the worker's onUserScriptMessage.
// It cannot receive one, so it holds a token-authenticated port
// (RUNTIME_PORT) the worker nudges instead.

import type { Spec } from '@shimbrowser/core/types';
import type { PreparedInstall, InstallProvenance } from './install';
import type { ExtensionMode } from './capabilities';
import type { VersionRecord } from './store';
import type { PendingConsent } from './attach-consent';
import type { SettingsPageField } from './settings';
import type { GrantView } from './credential-grants';
import type { VaultStatus } from './vault-keeper';

export type StorageMethod = 'get' | 'set' | 'delete' | 'list';

export type ToWorker =
  /** The page runtime, at document_start: which shims run on the sender's host and port. */
  | { type: 'bundle' }
  /** A handler's `api.storage` call, on the sender's origin. */
  | { type: 'storage'; method: StorageMethod; shimId: string; key?: string; value?: unknown }
  /** A handler's `api.settings.get(key)` / `getAll()`: the shim's declared keys, resolved. */
  | { type: 'settings'; method: 'get' | 'getAll'; shimId: string; key?: string }
  /** A handler's `api.fetch(url, opts)`, made by the worker; answers the result as `value`. */
  | { type: 'fetch'; shimId: string; url: unknown; opts?: unknown }
  /** An engine event the page reports (rule status, rebases, errors). */
  | { type: 'event'; shimId: string; kind: string; payload: Record<string, unknown> }
  /** Add a shim: the mode in force, to prepare against. */
  | { type: 'mode' }
  | { type: 'shims.list' }
  | { type: 'shims.setEnabled'; id: string; enabled: boolean }
  /** Puts these shims in this order, top first, among the places they hold. */
  | { type: 'shims.reorder'; ids: string[] }
  | { type: 'shims.uninstall'; id: string }
  /**
   * The popup's Remove: the shim stops at once and leaves the lists, and is
   * deleted for good once the undo window passes (REMOVE_UNDO_MS), unless
   * `shims.undoRemove` brings it back as it was.
   */
  | { type: 'shims.remove'; id: string }
  | { type: 'shims.undoRemove'; id: string }
  /** The shim as a `.shim` file (its spec as rebased, its handlers, its saved data): repair in Shim, or keep. */
  | { type: 'shims.export'; id: string; withData?: boolean }
  /** The shim's restorable snapshots. */
  | { type: 'shims.versions'; id: string }
  /** The settings page: the shim's declared fields with the values in force. */
  | { type: 'settings.fields'; id: string }
  /** The settings page: store a value for a declared field (checked against its type). */
  | { type: 'settings.set'; id: string; key: string; value: unknown }
  /** The settings page: forget a stored value, so the field reads its default again. */
  | { type: 'settings.clear'; id: string; key: string }
  /** A restore is a forward change: the current spec is snapshotted, the chosen one becomes the next version. */
  | { type: 'shims.restore'; id: string; version: number }
  /** Add a shim, after the user granted the hosts: write and register. */
  /**
   * `approveGrants`: the placed secrets the user approved on the review, in
   * the same click that asked Chrome for their sites' access (the worker
   * writes each grant only with that access held).
   */
  | { type: 'install.commit'; prepared: PreparedInstall; provenance: InstallProvenance; approveGrants?: string[] }
  /** The popup: whether the bridge to Claude Code is on, and its state. */
  | { type: 'bridge.status' }
  | { type: 'bridge.setEnabled'; enabled: boolean }
  /** Forget a site allowed "until Chrome restarts": its next session asks again. */
  | { type: 'bridge.forget'; scope: string }
  /** The open coding-agent sessions, with the tab each one works on. */
  | { type: 'sessions.list' }
  | { type: 'sessions.stop'; sessionId: string }
  /** The attach card: the requests waiting for an answer, and the answer to one. */
  | { type: 'attach.pending' }
  | { type: 'attach.answer'; id: string; answer: 'allow-once' | 'allow-host' | 'deny' }
  // The vault (settings page and popup only, sender.ts VAULT_MESSAGES). Each
  // is checked against its exact shape before it is answered (vaultMessageProblem).
  | { type: 'vault.status' }
  | { type: 'vault.setup'; passphrase: string }
  | { type: 'vault.unlock'; passphrase: string }
  | { type: 'vault.lock' }
  /** Forgot the passphrase: a new vault, every secret and grant cleared. `confirm` must be 'reset'. */
  | { type: 'vault.reset'; passphrase: string; confirm: 'reset' }
  | { type: 'vault.changePassphrase'; current: string; next: string }
  /** A new data key, every secret re-encrypted (after a suspected exposure). */
  | { type: 'vault.rotateKey'; passphrase: string }
  | { type: 'vault.setLockAfter'; ms: number }
  /** Enter a value for a shim's placed secret (sealed for its declared placement). */
  | { type: 'secrets.set'; id: string; key: string; value: string }
  | { type: 'secrets.clear'; id: string; key: string }
  /** A shim's placed secrets with their grants, for review. */
  | { type: 'grants.list'; id: string }
  /** Approve one placed secret exactly as reviewed (`review` from grants.list). */
  | { type: 'grants.approve'; id: string; key: string; review: string }
  | { type: 'grants.revoke'; id: string; key: string };

/** The exact fields each vault message carries (beside `type`), with their kinds. */
const VAULT_SHAPES: Record<string, Record<string, 'string' | 'number'>> = {
  'vault.status': {},
  'vault.setup': { passphrase: 'string' },
  'vault.unlock': { passphrase: 'string' },
  'vault.lock': {},
  'vault.reset': { passphrase: 'string', confirm: 'string' },
  'vault.changePassphrase': { current: 'string', next: 'string' },
  'vault.rotateKey': { passphrase: 'string' },
  'vault.setLockAfter': { ms: 'number' },
  'secrets.set': { id: 'string', key: 'string', value: 'string' },
  'secrets.clear': { id: 'string', key: 'string' },
  'grants.list': { id: 'string' },
  'grants.approve': { id: 'string', key: 'string', review: 'string' },
  'grants.revoke': { id: 'string', key: 'string' },
};
/** The longest string any vault message field may carry (a secret is at most 8 KiB of UTF-8). */
const VAULT_FIELD_MAX = 16 * 1024;

/** Why a vault message is malformed (unknown fields, missing ones, wrong kinds, too long), or null. */
export function vaultMessageProblem(msg: Record<string, unknown>): string | null {
  const shape = typeof msg.type === 'string' ? VAULT_SHAPES[msg.type] : undefined;
  if (!shape) return 'not a vault message';
  const keys = Object.keys(msg).filter((k) => k !== 'type');
  if (keys.length !== Object.keys(shape).length || keys.some((k) => !Object.hasOwn(shape, k))) return 'a vault message carries exactly its own fields';
  for (const [k, kind] of Object.entries(shape)) {
    const v = msg[k];
    if (typeof v !== kind) return `"${k}" must be a ${kind}`;
    if (typeof v === 'string' && v.length > VAULT_FIELD_MAX) return `"${k}" is too long`;
  }
  if (msg.type === 'vault.reset' && msg.confirm !== 'reset') return 'a reset is confirmed with "reset"';
  return null;
}

/**
 * One shim as the page runtime receives it: the spec with the installed id,
 * its cascade priority, and its handler modules (source, by name) for the
 * runtime to compile. The worker sends handlers only to a runtime in the
 * user-script world, where they compile; an isolated-world runtime gets
 * only the shims that run without one, and an empty map.
 */
export interface BundledShim {
  id: string;
  /** The spec, with the deploy baseline of the page's own kind in `bundleHash`. */
  spec: Spec;
  priority: number;
  /** The stored spec's version: a shim whose version moved (a rebase, a restore) boots again. */
  version: number;
  handlers: Record<string, string>;
  /**
   * Each rule's authored form (core's rule-form digest, over the stored
   * handler modules), by rule id. The runtime echoes it on every event about
   * the rule, so the worker keeps an outcome only while the stored rule is
   * still that form.
   */
  forms: Record<string, string>;
  /**
   * A digest of the shim's settings values (settings.ts settingsKey), when it
   * declares settings: a changed value reboots the shim, so its handlers read
   * the new one. The values themselves stay in the worker (api.settings).
   */
  settingsKey?: string;
}

export interface BundleAnswer {
  ok: true;
  mode: ExtensionMode;
  shims: BundledShim[];
  /**
   * The rules a session on this tab holds, by shim: each booted suppressed.
   * Apart from the list, since a held shim the list leaves out (disabled
   * under the preview) keeps its hold for when it is back.
   */
  held?: Record<string, string[]>;
  /** The hold sequence `held` is current as of; an older hold nudge arriving later is stale. */
  holdSeq?: number;
}

/** One installed shim as the popup lists it. */
export interface ShimSummary {
  id: string;
  name: string;
  enabled: boolean;
  hosts: string[];
  installedAt: number;
  ruleCount: number;
  /** Installed under a mode this browser no longer runs: it stays, disabled, until that mode is back. */
  needsFullMode: boolean;
  /** The stored spec's version, bumped by every rebase and restore. */
  version: number;
  /** Rules held for review: the ladder could not re-find their target after a site change. */
  review: ReviewItem[];
  /** The spec's one-line description, when it has one. */
  description?: string;
  /** The spec's statement of purpose, when it has one. */
  intent?: string;
  /** Fields the shim's settings declaration has: the popup links its settings page when there are any. */
  settingsCount: number;
  /** A required setting has no value and no default: the shim needs setup before it does what it says. */
  needsSetup: boolean;
  /** What that setup is: a secret (its API key) or another setting. */
  setupNeed: 'key' | 'settings' | null;
  /**
   * A shim that runs handlers or declares a secret has an authenticated world
   * of its own, which only a page load creates. `overlapping` names the shims
   * it was refused beside when Chrome's per-page world cap would be exceeded,
   * or null when it was admitted. The legacy field name is kept for the UI.
   */
  vault?: { overlapping: string[] | null };
  /** A shim that sends a secret, held back while the vault is locked. */
  waitingForVault: boolean;
}

/** How long a removed shim can be brought back before it is deleted. */
export const REMOVE_UNDO_MS = 10_000;

/** One open coding-agent session, as the popup and the settings page show it. */
export interface SessionView {
  sessionId: string;
  agent: string;
  intent: string;
  shimId: string;
  shimName: string;
  /** The shim was made by this session and isn't committed yet. */
  created: boolean;
  /** The tab it works on, while its page is open. */
  tabId: number | null;
  hostname: string | null;
  startedAt: number | null;
}

export interface ReviewItem {
  ruleId: string;
  reason: string;
  occurredAt: number;
}

/** The vault as the settings page and the popup show it. */
export interface VaultView {
  state: VaultStatus;
  /** When an unlocked vault locks on its own (the earlier of the idle window and the 12-hour limit). */
  expiresAt: number | null;
  lockAfterMs: number;
  /** What unlocking enables: every current grant, by shim name and plain description. */
  grants: Array<{ shimId: string; shimName: string; key: string; label: string; description: string; host: string }>;
  /** Whether the vault is turned on in this build; until it is, nothing installs a secret-bearing shim. */
  enabled: boolean;
}

/** One snapshot as the popup lists it. */
export type VersionSummary = Pick<VersionRecord, 'version' | 'at' | 'reason'>;

/** The bridge as the popup shows it. */
/** A removal that can still be undone: the shim, where it ran, and when Undo ends. */
export interface RemovingShim {
  id: string;
  name: string;
  hosts: string[];
  /** It needs a private world: undoing it starts it only with the next page load. */
  vault: boolean;
  until: number;
}

export interface BridgeStatus {
  enabled: boolean;
  /** The native host is connected (the extension's port to it is open). */
  connected: boolean;
  /** Why the last connection attempt failed, when it did. */
  error: string | null;
  sessions: number;
  /** Sites allowed "until Chrome restarts": a session there opens without asking. */
  allowedSites: string[];
}

export type WorkerAnswer =
  | BundleAnswer
  | { ok: true; bridge: BridgeStatus }
  | { ok: true; pending: PendingConsent[] }
  | { ok: true; sessions: SessionView[] }
  | { ok: true; value: unknown }
  | { ok: true; mode: ExtensionMode; shims: ShimSummary[]; removing?: RemovingShim[] }
  | { ok: true; mode: ExtensionMode; vault?: boolean }
  /** An install; `unapproved`: approved keys whose grant was not written (no site access). */
  | { ok: true; id: string; unapproved?: string[] }
  | { ok: true; file: string; fileName: string }
  | { ok: true; versions: VersionSummary[] }
  | { ok: true; name: string; fields: SettingsPageField[] }
  | { ok: true; vault: VaultView }
  | { ok: true; name: string; grants: GrantView[] }
  | { ok: true }
  | { ok: false; error: string };

/**
 * What the worker sends a page runtime: look again at what runs here
 * (`sync`); start every shim afresh (`reboot`: the other world's runtime
 * on this page was just retired and its teardown may have removed
 * stylesheets this one shares); or leave the document to a runtime in
 * the other world (`retire`: tear everything down, drop the mark, hold no
 * port). Retire goes to an isolated-world runtime once full mode is on,
 * so the user-script runtime the worker then injects can take the page
 * over, and to whichever of two runtimes on one page does not fit the mode.
 */
export type ToRuntime =
  /** Look again at what runs here. With `seq`, acked once the look is done, with the versions then running. */
  | { type: 'sync'; seq?: number }
  | { type: 'reboot' }
  | { type: 'retire' }
  /**
   * A session on this tab holds these rules of this shim (the whole set, not
   * a change): each is previewed, so the committed one stays down while the
   * hold lasts, through a reboot of the shim too. `seq` orders holds against
   * one another and against the bundle's `holdSeq`; the runtime acks it.
   */
  | { type: 'hold'; patchId: string; ruleIds: string[]; seq?: number }
  /** The session's connection to the page is gone: drop its previews (the DOM event) and release every hold. */
  | { type: 'session-closed'; seq?: number };

/**
 * The DOM event the page runtime dispatches when a session's connection
 * is gone: the session's own world, which the extension cannot reach any
 * other way then, drops every preview on it before the held rules come back.
 */
export const SESSION_CLOSE_EVENT = 'shim-core:session-closed';

/** The port a full-mode runtime opens to the worker, which nudges it there. */
export const RUNTIME_PORT = 'shim-runtime';

/**
 * The error a private world's message gets when its token is not its shim's
 * current one (rotated, revoked, or the worker's accounting interrupted):
 * the runtime tears down, and the next load boots with the new token.
 */
export const STALE_TOKEN = 'stale-token';

/**
 * The token a private world's runtime adds to every message (`auth`). The
 * worker takes it off before the message is narrowed and answered; it is
 * never echoed, logged or stored with the message.
 */
export function splitAuth(msg: object): { auth: unknown; rest: Record<string, unknown> } {
  const { auth, ...rest } = msg as Record<string, unknown>;
  return { auth, rest };
}

/**
 * What a runtime posts on its port: as it retires, whether it had run any
 * shim, so the worker reboots a surviving rival only when the teardown
 * can have taken something the survivor shares; and the ack of a hold.
 */
export type FromRuntime =
  /** The first message on an isolated declarative runtime's port: nothing is sent before it. */
  | { type: 'hello' }
  /** The first message on a private world's port: its token (vault.ts). Refused, the port is closed. */
  | { type: 'auth'; token: string }
  | { type: 'retiring'; booted: boolean }
  /**
   * A nudge with `seq` was seen: applied, or ignored as older than what the
   * runtime has. A sync's ack carries the spec version of each shim running
   * once the look was done, so a worker handing a commit over knows the
   * page runs the new version before it lets the held rules go.
   */
  | { type: 'ack'; seq: number; applied: boolean; versions?: Record<string, number> };

export function isFromRuntime(msg: unknown): msg is FromRuntime {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as { type?: unknown; booted?: unknown; seq?: unknown; applied?: unknown; versions?: unknown };
  if (m.type === 'hello') return true;
  if (m.type === 'auth') return typeof (msg as { token?: unknown }).token === 'string';
  if (m.type === 'retiring') return typeof m.booted === 'boolean';
  if (m.type !== 'ack' || typeof m.seq !== 'number' || typeof m.applied !== 'boolean') return false;
  if (m.versions === undefined) return true;
  return typeof m.versions === 'object' && m.versions !== null && Object.values(m.versions as Record<string, unknown>).every((v) => typeof v === 'number');
}

export function isToRuntime(msg: unknown): msg is ToRuntime {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as { type?: unknown; patchId?: unknown; ruleIds?: unknown; seq?: unknown };
  if (m.type === 'reboot' || m.type === 'retire') return true;
  if (m.seq !== undefined && typeof m.seq !== 'number') return false;
  if (m.type === 'sync' || m.type === 'session-closed') return true;
  return m.type === 'hold' && typeof m.patchId === 'string' && Array.isArray(m.ruleIds) && m.ruleIds.every((r) => typeof r === 'string');
}

export function isToWorker(msg: unknown): msg is ToWorker {
  return typeof msg === 'object' && msg !== null && typeof (msg as { type?: unknown }).type === 'string';
}
