// review — a deterministic, static review of a `.shim` file, in any of its
// five formats. It reads a parsed file and returns a versioned, JSON-
// serializable report of what the file reaches for: secrets it reads, doors by
// which data can leave, hosts it names, code that hides what it does, and the
// rules and capabilities it declares. Nothing runs. There is no network, no
// model and no clock, so the same input gives the same bytes out, and every
// scan is bounded because the source it reads is hostile.
//
// What it is: a filter. It catches the obvious and the careless and says so in
// findings, so a person or a registry can decide with the facts in front of
// them. What it is not: a proof. It cannot see what only exists at run time
// (an address built from a network response, a value read out of the page and
// used as a name), code reached through an alias it can't follow, behavior that
// depends on the site's own scripts, or intent. A determined author can write
// a handler it passes. The sandbox, not this module, is what bounds a shim's
// reach; this module makes the reach visible and refuses the plainly hostile.
//
// `reviewUpdate` is the same review for a new version of a shim: what the
// update adds. New reach in an update is never a pass, because an author who
// earned trust with one version should not carry it to another unread.

import { isRecord } from './is-record';
import { pathsWiden } from './path-coverage';
import { planCredentialRequest } from './credential-placement';
import type { CredentialUse } from './settings-schema';
import { fetchPatternsCovering, canonicalFetchHost } from './fetch-declaration';
import { checkFetchUrl, handlerFetchInit } from './fetch-policy';
import { credentialUseProblems } from './settings-schema';
import {
  INJECT_HTML_MAX_CHARS, INJECT_MAX_DEPTH, INJECT_MAX_NODES, cssReachReason, markupCssSources, restyleCssBody, scanMarkup, scanHtmlForActiveContent, validateInjectTree,
} from './inject-kinds';
import { mutationReachReason } from './mutation-reach';
import { selfContainedProblem, specHandlerMaps, type HandlerShape } from './handler-source';
import { lineCol, lineStarts } from './review-lex';
import { scanCode, stripTrailingEquals, type CodeScan, type Door, type DoorKind, type EstablishedUrl } from './review-scan';
import {
  bareHost, classifyUrlText, cssHasValueProbe, declaredFetchPatterns, fetchDeclarationCovers,
  cssResourceDestinations, fetchPermissionProblem, firstPartyScope, htmlFacts, isFetchPermission, markupCssDestinations, isFirstParty, type Dest,
} from './review-hosts';
import {
  DEFAULT_POLICY, REVIEW_VERSION, actionFor, severityFor, worst,
  type Finding, type ReviewPolicy, type ReviewReport, type ReviewSummary, type Verdict, type Where,
} from './review-types';

export * from './review-types';
export { parseFetchPermission, declaredFetchPatterns, fetchDeclarationCovers } from './review-hosts';

export interface ReviewOptions { policy?: ReviewPolicy }

// What the reviewer will read. Past a limit it stops reading that part and
// says so in a `review-limit-exceeded` finding, which flags.
export const REVIEW_LIMITS = {
  handlerChars: 600_000,
  totalChars: 6_000_000,
  handlers: 1500,
  rules: 5000,
  mutationsPerRule: 200,
  members: 500,
  hosts: 64,
  findings: 400,
  injectNodes: 500,
  files: 400,
  fileBytes: 2_000_000,
  evidenceChars: 140,
};

// The pieces of one shim the reviewer reads. The browser's import path and
// `reviewFile` both build this.
export interface ShimParts {
  name?: unknown;
  spec: unknown;
  handlers?: unknown;
  userData?: unknown;
  authoringHistory?: unknown;
  settings?: unknown;
}

const FETCH_CLASS: ReadonlySet<DoorKind> = new Set<DoorKind>([
  'fetch', 'api.fetch', 'xhr', 'beacon', 'websocket', 'eventsource', 'request', 'media', 'image', 'dom-src', 'html-resource', 'worker',
]);

const CHANNEL_LABEL: Record<DoorKind, string> = {
  fetch: 'fetch()',
  'api.fetch': 'api.fetch (cross-origin main-process fetch)',
  xhr: 'XMLHttpRequest',
  beacon: 'sendBeacon',
  websocket: 'WebSocket',
  eventsource: 'EventSource',
  request: 'Request',
  media: 'media load',
  image: 'image beacon (new Image)',
  'dom-src': 'resource load (src)',
  'html-resource': 'resource load (markup)',
  worker: 'worker',
  import: 'dynamic import()',
  postmessage: 'postMessage',
  navigation: 'navigation',
  'window-open': 'window.open',
  webrtc: 'WebRTC',
};

// Reading something secret, or watching what the person does.
const SENSITIVE_IDS = [
  'cookie-read', 'storage-sweep', 'storage-secret-key-read', 'indexeddb-access', 'clipboard-read', 'credentials-api',
  'credential-field-literal', 'form-submit-intercept', 'network-hook', 'keystroke-listener', 'clipboard-listener',
];
// Sensitive reads strong enough to matter alongside a host the shim declared.
const STRONG_SENSITIVE_IDS = SENSITIVE_IDS.filter((id) => id !== 'keystroke-listener' && id !== 'clipboard-listener');
// Reach that no declaration covers.
const TAINTED_REACH_IDS = [
  'undeclared-reach', 'obfuscated-destination', 'api-fetch-dynamic-destination', 'navigation-with-data',
  'postmessage-cross-origin', 'postmessage-wildcard', 'webrtc-channel',
];
const OBFUSCATION_IDS = [
  'obfuscated-name', 'obfuscated-destination', 'encoded-literal', 'escaped-string', 'packed-literal', 'minified-source',
  'obfuscator-identifiers', 'identifier-escape', 'eval', 'function-constructor', 'string-timer', 'dynamic-global-access',
  'source-pragma', 'hidden-offscreen-code', 'bidi-control-chars', 'invisible-chars', 'non-ascii-identifier',
];

// ---------------------------------------------------------------- text safety

// Evidence and names come from hostile files and end up in terminals and cards:
// control, bidirectional and invisible characters are shown as escapes, and
// runs of whitespace collapse.
function safeText(text: string, max: number): string {
  let out = '';
  let space = false;
  for (const ch of text) {
    if (out.length >= max) { out += '…'; break; }
    const c = ch.codePointAt(0) ?? 0;
    if (c === 32 || c === 9 || c === 10 || c === 13) { if (!space && out.length > 0) out += ' '; space = true; continue; }
    space = false;
    const hidden = c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e)
      || (c >= 0x2060 && c <= 0x2064) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff || c === 0xad || c === 0x061c || c === 0x2028 || c === 0x2029;
    out += hidden ? `\\u{${c.toString(16)}}` : ch;
  }
  return out;
}

const clean = (value: unknown, max = 120): string => (typeof value === 'string' ? safeText(value, max) : '');

// ------------------------------------------------------------------ accumulator

interface Scope {
  shimId: string;
  host?: string;
  // The sites the shim runs on: what counts as its own.
  ownHosts: string[];
  // `fetch:<host>` patterns it declares.
  declared: string[];
  composition: boolean;
}

// A finding's raw identity, for comparing findings across versions (see Acc.ctx).
const RAW_IDENTITY = new WeakMap<Finding, string>();

// What may be listed as a host: a DNS name or an IP literal, with an optional port, in ASCII. Anything else (a space, a
// control character, a path, a Unicode look-alike) is text from the file, not a destination.
const HOSTNAME = /^(?:\[[0-9a-fA-F:.]{2,45}\]|[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,251}[a-zA-Z0-9])?)(?::[0-9]{1,5})?$/;
function isHostname(host: string): boolean { return host.length <= 260 && HOSTNAME.test(host); }

class Acc {
  readonly findings: Finding[] = [];
  readonly firstParty = new Set<string>();
  readonly thirdParty = new Set<string>();
  readonly channels = new Set<string>();
  readonly surfaces = new Set<string>();
  readonly permissions = new Set<string>();
  readonly declared = new Set<string>();
  readonly matchHosts = new Set<string>();
  readonly matchPaths = new Set<string>();
  readonly kinds = new Set<string>();
  usesAi = false;
  // Some door's address is not a path on the page's own origin.
  nonRelativeEgress = false;
  bytes = 0;
  handlers = 0;
  rules = 0;
  limited = false;
  includesData = false;
  includesConversation = false;
  includesSettings = false;
  // Files recognised as inert data (images, fonts, media, plain data): counted, not read.
  inertFiles = 0;
  // The file's placed secrets, by setting key: a `secret` setting with a valid `use` (what the broker's placement reads).
  readonly placedUses = new Map<string, CredentialUse>();
  // The hosts api.fetch calls reach (as the broker parses them): the only ones a `fetch:` declaration can be used by.
  readonly brokeredHosts = new Set<string>();
  private readonly keys = new Set<string>();
  // The raw, unmodified identity of what is being reviewed (spec id, host key, rule id, handler name, file path), kept
  // beside the cleaned display strings in `where`: dedupe and an update's comparison go by these, never by the
  // truncated and escaped text a person reads.
  readonly ctx: { shim?: string; host?: string; rule?: string; handler?: string; file?: string; unit: number } = { unit: 0 };

  constructor(readonly policy: ReviewPolicy) {}

  add(id: string, where: Where, evidence: string, message: string): void {
    const c = this.ctx;
    const identity = [id, c.shim ?? '', c.host ?? '', c.file ?? '', c.rule ?? '', c.handler ?? '', evidence.slice(0, 4000)].join('\u0000');
    const key = `${identity}\u0000${c.unit}\u0000${where.span?.start ?? ''}\u0000${where.shim ?? ''}\u0000${where.host ?? ''}\u0000${where.rule ?? ''}`;
    if (this.keys.has(key)) return;
    this.keys.add(key);
    const finding: Finding = {
      id,
      severity: severityFor(id),
      action: actionFor(id, this.policy),
      where,
      evidence: safeText(evidence, REVIEW_LIMITS.evidenceChars),
      message: safeText(message, 300),
    };
    RAW_IDENTITY.set(finding, identity);
    this.findings.push(finding);
  }

  limit(where: Where, message: string): void {
    this.limited = true;
    this.add('review-limit-exceeded', where, message, `${message}, so part of the file was not reviewed`);
  }

  host(host: string, scope: Scope): void {
    // Only a hostname enters the summary's host lists: any other string is not a destination (the caller reports it).
    if (!isHostname(host)) return;
    if (isFirstParty(host, scope.ownHosts)) this.firstParty.add(host);
    else this.thirdParty.add(host);
  }
}

function whereFor(scope: Scope, extra: Partial<Where> = {}): Where {
  const where: Where = { shim: scope.shimId };
  if (scope.host !== undefined) where.host = scope.host;
  return { ...where, ...extra };
}

// The first `max` of a list, saying so when some were left out: a cap that
// drops input is a `review-limit-exceeded` finding, never a silent pass.
function cap<T>(acc: Acc, scope: Scope, list: readonly T[], max: number, what: string): T[] {
  if (list.length > max) acc.limit(whereFor(scope), `more than ${max} ${what}`);
  return list.slice(0, max);
}

// ---------------------------------------------------------------- code units

// `shape` is how the source is compiled: a rule's own handlers as an expression ('inline'), a file's handler map as a module.
interface Unit { name: string; rule?: string; source: string; mainWorld: boolean; shape: HandlerShape }

// Every source string a file carries, each reviewed: a rule's own handlers (keyed by rule and name), the
// file's handler map, a global shim's default and its shared code. The same name at more than one level is
// reported (which one runs is the engine's business, not something a reader can see), so no source hides
// behind another of its name.
interface UnitSet { units: Unit[]; shadowed: string[]; notSource: string[] }

function collectUnits(
  rules: unknown[],
  maps: readonly { location: string; handlers: unknown }[],
): UnitSet {
  const referenced = new Map<string, string>();
  const mainWorld = new Set<string>();
  const levels = new Map<string, Set<string>>();
  const notSource: string[] = [];
  const raw: { name: string; source: string; rule?: string; shape: HandlerShape; level: string }[] = [];
  const addLevel = (name: string, level: string): void => {
    const set = levels.get(name) ?? new Set<string>();
    set.add(level);
    levels.set(name, set);
  };
  const take = (bag: unknown, level: string, shape: HandlerShape, rule?: string): void => {
    if (typeof bag !== 'object' || bag === null) return;
    for (const [name, src] of Object.entries(bag)) {
      if (typeof src !== 'string') { notSource.push(name); continue; }
      addLevel(name, level);
      raw.push({ name, source: src, ...(rule !== undefined ? { rule } : {}), shape, level });
    }
  };
  rules.forEach((rule, index) => {
    if (!isRecord(rule)) return;
    const ruleId = typeof rule.id === 'string' ? rule.id : '';
    for (const mut of Array.isArray(rule.mutations) ? rule.mutations.slice(0, REVIEW_LIMITS.mutationsPerRule) : []) {
      if (!isRecord(mut)) continue;
      for (const field of ['handler', 'transform', 'wrap']) {
        const name = mut[field];
        if (typeof name !== 'string') continue;
        if (!referenced.has(name)) referenced.set(name, ruleId);
        if (field !== 'handler') mainWorld.add(name);
      }
    }
    take(rule.handlers, `rule ${index}`, 'inline', ruleId);
  });
  // Every map the file and spec carry (core's handler-source enumeration): the file's own, the spec's, the default's.
  // Shared code is its own namespace.
  const shared: unknown[] = [];
  for (const m of maps) {
    if (m.location === 'shared') shared.push(m.handlers);
    else take(m.handlers, m.location, 'module');
  }
  const units: Unit[] = raw.map((r) => {
    const rule = r.rule ?? referenced.get(r.name);
    return { name: r.name, ...(rule ? { rule } : {}), source: r.source, mainWorld: mainWorld.has(r.name), shape: r.shape };
  });
  for (const bag of shared) {
    if (typeof bag !== 'object' || bag === null) continue;
    for (const [name, src] of Object.entries(bag)) {
      if (typeof src === 'string') units.push({ name: `shared.${name}`, source: src, mainWorld: false, shape: 'module' });
      else notSource.push(`shared.${name}`);
    }
  }
  units.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : cmp(a.rule, b.rule)));
  const shadowed = [...levels.entries()].filter(([, set]) => set.size > 1).map(([name]) => name).sort();
  return { units, shadowed, notSource };
}

function excerpt(source: string, s: number, e: number): string {
  return source.slice(Math.max(0, s), Math.min(source.length, Math.max(e, s + 1), s + 400));
}

function reviewUnits(acc: Acc, scope: Scope, set: UnitSet): void {
  for (const name of set.shadowed) {
    acc.add('handler-shadowed', whereFor(scope, { handler: clean(name) }), clean(name), `a handler named ${clean(name)} is defined more than once (in a rule and in the file's handlers, or in two rules), so which one runs is not visible here; every copy was reviewed`);
  }
  for (const name of set.notSource) {
    acc.add('not-reviewed', whereFor(scope, { handler: clean(name) }), clean(name), `the handler ${clean(name)} is not a string of source, so it was not reviewed`);
  }
  for (const unit of set.units) {
    if (acc.handlers >= REVIEW_LIMITS.handlers) { acc.limit(whereFor(scope), `more than ${REVIEW_LIMITS.handlers} handlers`); return; }
    acc.handlers += 1;
    acc.ctx.unit += 1;
    acc.ctx.handler = unit.name;
    acc.ctx.rule = unit.rule;
    reviewSource(acc, scope, unit.source, { handler: clean(unit.name), ...(unit.rule ? { rule: clean(unit.rule) } : {}) }, unit.mainWorld, unit.shape);
    acc.ctx.handler = undefined;
    acc.ctx.rule = undefined;
  }
}

// One body of JavaScript: a handler, or a composition's script file.
function reviewSource(acc: Acc, scope: Scope, sourceIn: string, at: Partial<Where>, mainWorld: boolean, shape?: HandlerShape): void {
  let source = sourceIn;
  if (source.length > REVIEW_LIMITS.handlerChars) {
    acc.limit(whereFor(scope, at), `a handler over ${REVIEW_LIMITS.handlerChars} characters`);
    source = source.slice(0, REVIEW_LIMITS.handlerChars);
  }
  if (acc.bytes + source.length > REVIEW_LIMITS.totalChars) {
    acc.limit(whereFor(scope, at), `more than ${REVIEW_LIMITS.totalChars} characters of code`);
    return;
  }
  acc.bytes += source.length;
  // The product's own check that a source can't leave the wrapper it is placed in; one that fails is withheld at delivery.
  if (shape !== undefined && sourceIn.length <= REVIEW_LIMITS.handlerChars) {
    const escape = selfContainedProblem(shape, sourceIn);
    if (escape !== null) acc.add('handler-not-self-contained', whereFor(scope, at), clean(escape, 120), `its source fails the product's own self-contained check (${clean(escape, 120)}): it can leave the wrapper it is placed in`);
  }
  const scan: CodeScan = scanCode(source);
  const starts = lineStarts(source);
  const where = (s: number, e: number): Where => {
    const lc = lineCol(starts, s);
    return whereFor(scope, { ...at, span: { start: s, end: Math.max(e, s), line: lc.line, column: lc.column } });
  };
  for (const raw of scan.findings) {
    acc.add(raw.id, where(raw.s, raw.e), excerpt(source, raw.s, raw.e), raw.message);
    if (raw.id === 'review-limit-exceeded') acc.limited = true;
  }
  for (const surface of scan.surfaces) {
    acc.surfaces.add(surface);
    if (surface === 'ai') acc.usesAi = true;
  }
  if (mainWorld) {
    acc.add('main-world-handler', whereFor(scope, at), clean(at.handler ?? ''), 'runs in the page\'s own scripts, where the site\'s code can see it');
  }

  const doorHosts = new Set<string>();
  let reachesOut = false;
  for (const door of scan.doors) {
    reachesOut = reachesOut || (door.dest.t !== 'relative' && door.dest.t !== 'none') || door.kind === 'api.fetch';
    reviewDoor(acc, scope, door, where(door.s, door.e), excerpt(source, door.s, door.e), doorHosts);
  }
  for (const lit of scan.literalHosts) {
    if (doorHosts.has(lit.host)) continue;
    doorHosts.add(lit.host);
    acc.host(lit.host, scope);
    if (firstPartyScope(lit.host, scope.ownHosts) !== 'all') {
      acc.add('third-party-host-literal', where(lit.s, lit.s + 1), lit.host, `names another site, ${lit.host}`);
    }
  }
  if (scan.gates.length > 0 && reachesOut) {
    const g = scan.gates[0];
    if (g) acc.add('delayed-egress-gate', where(g.s, g.e), excerpt(source, g.s, g.e), 'gates behavior that reaches out on time, chance or a count');
  }
}

// The three product checks that need the WHOLE request are called through these, and only these take an
// `EstablishedUrl`: a value the scan established exactly (see review-scan.ts). A prefix, a cut token, a value with data
// after it or a constant can't be passed, so a check is never answered for text that is not the final string.
//   planWhole  -> planCredentialRequest (the broker's first step for a placed-secret request)
//   checkWhole -> checkFetchUrl (the URL rule api.fetch applies)
//   hostOf     -> the hostname the broker sees, from the parsed URL (then canonicalFetchHost judges it)
function planWhole(url: EstablishedUrl, headers: Record<string, string>, secrets: string[], placedUse: (k: string) => CredentialUse | undefined): ReturnType<typeof planCredentialRequest> {
  return planCredentialRequest({ url, headers, secrets, placedUse });
}
function checkWhole(url: EstablishedUrl): ReturnType<typeof checkFetchUrl> {
  return checkFetchUrl(url);
}
function hostOf(url: EstablishedUrl): string | null {
  try { return new URL(url).hostname; } catch { return null; }
}

// `window.api.fetch(host, path, options)` in a composition: the host argument against the manifest's declared hosts,
// exactly (the composition broker compares the manifest's own canonical spelling). Whether a declared endpoint matches
// the method and path is not established here, so a declared host is listed with its path when one was literal.
function reviewCompositionFetch(acc: Acc, scope: Scope, door: Door, where: Where, evidence: string): void {
  const host = door.args?.first;
  const path = door.args?.second;
  if (host === undefined) {
    acc.add('api-fetch-dynamic-destination', where, evidence, 'calls window.api.fetch with a host it computes, so which declared host it reaches is not visible');
    return;
  }
  acc.channels.add(CHANNEL_LABEL['api.fetch']);
  acc.nonRelativeEgress = true;
  if (!isHostname(host)) {
    acc.add('api-fetch-dynamic-destination', where, evidence, 'calls window.api.fetch with a host argument that is not a hostname, so where it goes is not visible');
    return;
  }
  acc.brokeredHosts.add(host);
  acc.host(host, scope);
  const shown = `${host}${path !== undefined ? ` ${clean(path, 100)}` : ''}`;
  if (scope.declared.includes(host)) {
    acc.add('declared-reach', where, `${evidence} -> ${shown}`, `reaches ${clean(host, 253)}, a host the composition's manifest declares${path !== undefined ? ` (the path ${clean(path, 100)}; whether a declared endpoint matches it is not established)` : ''}`);
  } else {
    acc.add('undeclared-reach', where, `${evidence} -> ${shown}`, `reaches ${clean(host, 253)}, which the composition's manifest does not declare`);
  }
}

function reviewDoor(acc: Acc, scope: Scope, door: Door, where: Where, evidence: string, doorHosts: Set<string>): void {
  const dest = door.dest;
  const kind = door.kind;
  const label = CHANNEL_LABEL[kind];
  if (dest.t === 'host' || (dest.t === 'unknown' && kind !== 'dom-src' && kind !== 'html-resource')) acc.nonRelativeEgress = true;
  if (dest.t === 'host' || dest.t === 'none' || dest.t === 'unknown' || kind === 'api.fetch' || kind === 'fetch' || kind === 'webrtc') {
    if (kind !== 'dom-src' && kind !== 'html-resource') acc.channels.add(label);
    else if (dest.t === 'host') acc.channels.add(label);
  }
  if (kind === 'webrtc') {
    acc.add('webrtc-channel', where, evidence, 'opens a direct peer channel to other hosts. The world policy for a trusted import is documented not to cover this route.');
    return;
  }
  // A composition's `window.api.fetch(host, path, options)` is not the shim call: its first argument is a host name,
  // compared exactly with the manifest's declared hosts, and none of the shim rules (`fetch:` declarations,
  // `checkFetchUrl`, placed secrets) applies to it.
  if (kind === 'api.fetch' && scope.composition) {
    reviewCompositionFetch(acc, scope, door, where, evidence);
    return;
  }
  // Only api.fetch goes through the broker: its rules (a `fetch:` declaration, the canonical hostname, a placed
  // secret) apply to it and to nothing else. Every other door starts in the page itself and is governed by the page's
  // own policy; a declaration covers none of them.
  const brokered = kind === 'api.fetch';
  // What the broker sees is the URL parsed first and then its hostname, so that is what is compared.
  let gateHost = dest.t === 'host' ? dest.host : '';
  let gateCanonical = dest.t === 'host' ? dest.canonical : true;
  // Only a whole, established address has a hostname the broker sees; for a partial one the host is what was readable.
  const whole = door.literalUrl !== undefined;
  if (brokered && dest.t === 'host' && door.literalUrl !== undefined) {
    const parsed = hostOf(door.literalUrl);
    if (parsed !== null) {
      gateHost = parsed;
      gateCanonical = canonicalFetchHost(gateHost) !== null;
    } else {
      gateCanonical = false;
    }
  }
  // A placed-secret call has three outcomes, and the review says only what it established: (a) the product accepts it
  // (`planCredentialRequest`, the broker's first step, with the call's own literal URL, keys and header names),
  // (b) the product refuses it (the planner's own reason), (c) it could not be established because the address, keys or
  // headers are not literal, which is said as that and is never worded as a refusal.
  let placedOk = false;
  if (brokered && door.secrets) {
    const sec = door.secrets;
    if (sec.names === null || door.literalUrl === undefined || sec.headers === null) {
      acc.add('placed-secret-unchecked', where, evidence, 'names secrets, but its destination, keys or headers could not be read, so its placement could not be checked');
    } else {
      // What the call can send as headers is what the product's own normaliser keeps of the literal options: only a
      // property with a STRING value is a header (`handlerFetchInit`); the rest is discarded before the broker sees it.
      const plan = planWhole(door.literalUrl, handlerFetchInit({ headers: sec.headers }).headers, sec.names, (k) => acc.placedUses.get(k));
      if (plan.ok) placedOk = true;
      else acc.add('placed-secret-mismatch', where, evidence, `names secrets that have no matching placement for this call, so the broker refuses it (${clean(plan.error, 160)})`);
    }
  }
  // A plain api.fetch with a literal address is checked by the product's own URL check (`checkFetchUrl`, the rule both
  // brokers apply): an address it refuses is reported as refused, with that reason, and is not reach. api.fetch takes an
  // absolute http(s) URL, so a relative one is refused as an invalid url. A computed address is left to the findings
  // below. (A composition's api.fetch has another signature and is not judged here.)
  let refused: string | null = null;
  if (brokered && !scope.composition && !door.secrets && door.literalUrl !== undefined) {
    const check = checkWhole(door.literalUrl);
    if (!check.ok) refused = check.error;
  }
  if (refused !== null && dest.t !== 'host') {
    acc.add('api-fetch-refused', where, evidence, `api.fetch refuses this address (${clean(refused, 160)})`);
  }
  if (dest.t === 'host') {
    doorHosts.add(dest.host);
    acc.host(dest.host, scope);
    if (refused !== null) {
      acc.add('api-fetch-refused', where, `${evidence} -> ${dest.host}`, `api.fetch refuses this address (${clean(refused, 160)})`);
      return;
    }
    if (brokered) acc.brokeredHosts.add(gateHost);
    const own = firstPartyScope(dest.host, scope.ownHosts);
    if (own === 'all') return;
    if (brokered && whole && !gateCanonical) {
      acc.add('non-canonical-host', where, `${evidence} -> ${gateHost}`, `reaches ${gateHost}, whose hostname is not in the one canonical spelling (for example a trailing dot), so the fetch broker refuses it`);
    }
    if (placedOk) {
      acc.add('placed-secret-fetch', where, `${evidence} -> ${dest.host}`, `sends a placed secret to ${dest.host}, which its placement authorises instead of a fetch declaration`);
      return;
    }
    const data = door.viaData ? ' with data in the address' : (!whole && brokered ? ' (the address was not read in full, so only its host is reported)' : '');
    if (door.obf) {
      acc.add('obfuscated-destination', where, `${evidence} -> ${dest.host}`, `reaches ${dest.host} through an address built to hide it${data}`);
      return;
    }
    if (kind === 'import') {
      acc.add('remote-code-load', where, `${evidence} -> ${dest.host}`, `loads code from ${dest.host}`);
    } else if (kind === 'postmessage') {
      acc.add('postmessage-cross-origin', where, `${evidence} -> ${dest.host}`, `posts a message to ${dest.host}`);
    } else if (kind === 'navigation' || kind === 'window-open') {
      if (door.viaData) acc.add('navigation-with-data', where, `${evidence} -> ${dest.host}`, `sends the page to ${dest.host} with data in the address`);
      else acc.add('third-party-host-literal', where, dest.host, `links to another site, ${dest.host}`);
    } else if (FETCH_CLASS.has(kind)) {
      const declared = brokered && gateCanonical && fetchDeclarationCovers(scope.declared, gateHost);
      if (declared) acc.add('declared-reach', where, `${evidence} -> ${dest.host}`, `reaches ${dest.host}, which the shim declares${door.viaData ? ', with data in the address' : (!whole ? ', from the part of the address that was read' : '')}`);
      else {
        const load = kind === 'dom-src' || kind === 'html-resource' || kind === 'image' || kind === 'media'
          ? ' (a load of an image, frame or stylesheet, which the world policy for a trusted import is documented not to cover)' : '';
        const page = brokered ? '' : scope.composition ? ', as a request the page makes in this file (not a call through window.api)' : ', from the page itself, which only the page\'s own policy governs (a fetch declaration does not cover it)';
        // A destination on another of the shim's own hosts is a different site from the page it is reached from.
        if (own === 'some') acc.add('cross-site-within-match', where, `${evidence} -> ${dest.host}`, `reaches ${dest.host}, another of the sites it runs on, from a page on a different one${data}${load}`);
        else acc.add('undeclared-reach', where, `${evidence} -> ${dest.host}`, `reaches ${dest.host}${brokered ? ', which the shim does not declare' : ''}${page}${data}${load}`);
      }
    }
    return;
  }
  if (dest.t === 'unknown') {
    if (kind === 'api.fetch' && !scope.composition) {
      acc.add('api-fetch-dynamic-destination', where, evidence, 'calls api.fetch with an address it computes, so where it goes is not visible');
    } else if (FETCH_CLASS.has(kind) && kind !== 'dom-src' && kind !== 'html-resource' && kind !== 'api.fetch') {
      acc.add('egress-dynamic-destination', where, evidence, `sends a ${label} request to an address it computes`);
    }
  }
}

// ------------------------------------------------------------- declarative rules

function reviewRefreshes(acc: Acc, where: Where, refreshes: { read: string }[], label: string): void {
  for (const r of refreshes) {
    const tail = r.read === 'unreadable' ? ', and its target could not be read' : r.read === 'host' ? ' to another address' : '';
    acc.add('meta-refresh', where, `${label}: ${r.read}`, `declares an automatic navigation (a meta refresh)${tail}`);
  }
}

function reviewResource(acc: Acc, scope: Scope, where: Where, dest: Dest, evidence: string): void {
  if (dest.t !== 'host') return;
  acc.host(dest.host, scope);
  if (isFirstParty(dest.host, scope.ownHosts)) return;
  acc.channels.add(CHANNEL_LABEL['html-resource']);
  // A resource load starts in the page: a fetch declaration (which governs api.fetch only) covers nothing here.
  acc.add('undeclared-reach', where, `${evidence} -> ${dest.host}`, `loads ${dest.host} from the page itself, which only the page's own policy governs (a fetch declaration does not cover it)`);
}

// The resource destinations CSS carries, for the summary and an update's comparison (the decision about whether CSS
// may name a resource is the shared policy's, below). An address that can't be read is reported as that.
function noteCssDestinations(acc: Acc, scope: Scope, where: Where, css: string, label: string, markup = false): void {
  if (css.length === 0) return;
  const found = markup ? markupCssDestinations(css) : cssResourceDestinations(css);
  for (const host of found.hosts) acc.host(host, scope);
  if (found.unreadable > 0) acc.add('resource-address-unreadable', where, `${label}: ${found.unreadable}`, 'has a resource reference with an unreadable address');
  if (found.truncated) acc.limit(where, 'a stylesheet with more resource references than the scan reads');
}

// What the declarative tier would refuse a static mutation for, by the one
// policy the product asks (`mutationReachReason`: the inject kinds' strict
// reach rules on the exact strings the engine emits), plus the signals that
// policy doesn't express. An untrusted shim's CSS may name no resource at all,
// so this says the product withholds it; a shim that is trusted or authored
// here still runs it, and the finding says what it would load.
function reviewReach(acc: Acc, scope: Scope, where: Where, mut: Record<string, unknown> & { kind: string }, anchorText: string): void {
  if (mut.kind === 'inject-element') {
    // Measured here without recursing: the engine refuses a tree past its limits, and the policy must not be walked into one.
    const measure = measureTree(mut.element);
    if (measure.depth > INJECT_MAX_DEPTH || measure.nodes > INJECT_MAX_NODES) {
      acc.limit(where, `an injected element tree past ${INJECT_MAX_NODES} elements or ${INJECT_MAX_DEPTH} levels`);
      acc.add('inject-invalid', where, '', 'injects an element tree larger than the engine accepts');
      return;
    }
    for (const problem of validateInjectTree(mut.element).slice(0, 3)) acc.add('inject-invalid', where, problem, `injects an element the engine refuses: ${problem}`);
  }
  if (mut.kind === 'inject-html' && typeof mut.html === 'string') {
    if (mut.html.length > INJECT_HTML_MAX_CHARS) acc.limit(where, `markup over ${INJECT_HTML_MAX_CHARS} characters`);
    for (const found of scanHtmlForActiveContent(mut.html).slice(0, 3)) acc.add('html-injection-active', where, clean(found, 100), `injects markup that is active: ${found}`);
  }
  // Where its resource references point, for the summary and an update's comparison.
  if (mut.kind === 'restyle') noteCssDestinations(acc, scope, where, restyleCssBody(isRecord(mut.properties) ? mut.properties : undefined, false) ?? '', 'restyle');
  else if (mut.kind === 'inject-html' && typeof mut.html === 'string') {
    noteCssDestinations(acc, scope, where, mut.html.slice(0, 65536), 'inject-html', true);
    const injected = htmlFacts(mut.html);
    for (const dest of injected.resources) if (dest.t === 'host') acc.host(dest.host, scope);
    reviewRefreshes(acc, where, injected.refreshes, 'inject-html');
    reviewMarkupFacts(acc, where, injected, 'inject-html');
  } else if (mut.kind === 'inject-element') {
    noteCssDestinations(acc, scope, where, mutationProbeText(mut), 'inject-element');
    for (const value of elementResourceValues(mut.element)) {
      const dest = classifyUrlText(value, false);
      if (dest.t === 'host') acc.host(dest.host, scope);
      else if (dest.t === 'unknown') acc.add('resource-address-unreadable', where, 'inject-element', 'has a resource reference with an unreadable address');
    }
  }
  const reason = mutationReachReason(mut);
  if (reason === null) return;
  const text = mutationProbeText(mut) + ' ' + anchorText;
  const markup = mut.kind === 'inject-element' || mut.kind === 'inject-html';
  if (cssHasValueProbe(text)) {
    acc.add('css-exfiltration', where, `${mut.kind}: ${reason}`, `styles pick out values on the page and name another address (${reason}), which can report them; the declarative tier refuses this`);
  } else if (markup) {
    acc.add('markup-resource-reference', where, `${mut.kind}: ${reason}`, `injects markup that names an address (${reason}), which the declarative tier refuses`);
  } else {
    acc.add('css-resource-reference', where, `${mut.kind}: ${reason}`, `styles name an address (${reason}), which the declarative tier refuses`);
  }
}

// The selector-bearing strings of an anchor (its primary and fallbacks), read field by field and capped: never
// the whole anchor serialized, which a hostile extra field could make arbitrarily deep.
function anchorSelectorText(anchor: unknown): string {
  if (!isRecord(anchor)) return '';
  const out: string[] = [];
  const take = (a: unknown): void => {
    if (!isRecord(a)) return;
    for (const field of ['kind', 'value', 'name', 'label', 'role', 'text', 'attr']) {
      const v = a[field];
      if (typeof v === 'string') out.push(v.slice(0, 500));
    }
  };
  take(anchor.primary);
  if (Array.isArray(anchor.fallbacks)) for (const f of anchor.fallbacks.slice(0, 20)) take(f);
  return safeText(out.join(' '), 4000);
}

// The strings of a static mutation a stylesheet probe could read (property names and values, markup, an
// element tree's text and style and attributes), by a bounded walk of the fields that carry text: never the
// whole mutation serialized. An inject-element tree has already been measured by the caller.
function mutationProbeText(mut: Record<string, unknown>): string {
  const out: string[] = [];
  let budget = 65536;
  const push = (v: unknown): void => {
    if (typeof v !== 'string' || budget <= 0) return;
    const piece = v.slice(0, budget);
    out.push(piece);
    budget -= piece.length;
  };
  if (isRecord(mut.properties)) for (const [k, v] of Object.entries(mut.properties).slice(0, 200)) { push(k); push(v); }
  push(mut.html);
  const stack: unknown[] = [mut.element];
  let seen = 0;
  while (stack.length > 0 && seen < 200 && budget > 0) {
    const node = stack.pop();
    if (!isRecord(node)) continue;
    seen += 1;
    push(node.text);
    if (isRecord(node.style)) for (const [k, v] of Object.entries(node.style).slice(0, 100)) { push(k); push(v); }
    if (isRecord(node.attrs)) for (const [k, v] of Object.entries(node.attrs).slice(0, 100)) { push(k); push(v); }
    if (Array.isArray(node.children)) for (const c of node.children.slice(0, 100)) stack.push(c);
  }
  return out.join(' ');
}

const ELEMENT_RESOURCE_ATTRS = new Set(['src', 'srcset', 'poster', 'data', 'action', 'formaction', 'background']);

// The resource attribute values in an element tree, by a bounded iterative walk.
function elementResourceValues(root: unknown): string[] {
  const out: string[] = [];
  const stack: unknown[] = [root];
  let seen = 0;
  while (stack.length > 0 && seen < 200) {
    const node = stack.pop();
    if (!isRecord(node)) continue;
    seen += 1;
    if (isRecord(node.attrs)) {
      for (const [k, v] of Object.entries(node.attrs).slice(0, 100)) if (typeof v === 'string' && ELEMENT_RESOURCE_ATTRS.has(k.toLowerCase())) out.push(v.slice(0, 2048));
    }
    if (Array.isArray(node.children)) for (const c of node.children.slice(0, 100)) stack.push(c);
  }
  return out;
}

// Depth and node count of an element tree, by a bounded iterative walk.
function measureTree(root: unknown): { depth: number; nodes: number } {
  let nodes = 0;
  let depth = 0;
  const stack: { node: unknown; d: number }[] = [{ node: root, d: 1 }];
  while (stack.length > 0 && nodes < 5000) {
    const top = stack.pop();
    if (!top || !isRecord(top.node)) continue;
    nodes += 1;
    depth = Math.max(depth, top.d);
    if (Array.isArray(top.node.children)) {
      for (const child of top.node.children.slice(0, 5000)) stack.push({ node: child, d: top.d + 1 });
    }
  }
  return { depth, nodes: stack.length > 0 ? 5000 : nodes };
}

function reviewRules(acc: Acc, scope: Scope, rulesIn: unknown): void {
  const rules = Array.isArray(rulesIn) ? rulesIn : [];
  if (rules.length > REVIEW_LIMITS.rules) acc.limit(whereFor(scope), `more than ${REVIEW_LIMITS.rules} rules`);
  for (const rule of rules.slice(0, REVIEW_LIMITS.rules)) {
    if (!isRecord(rule)) { acc.add('not-reviewed', whereFor(scope), '', 'a rule that is not an object was not reviewed'); continue; }
    acc.rules += 1;
    const ruleId = clean(rule.id);
    const where = whereFor(scope, { rule: ruleId });
    acc.ctx.rule = typeof rule.id === 'string' ? rule.id : '';
    const anchorText = anchorSelectorText(rule.anchor);
    const muts = cap(acc, scope, Array.isArray(rule.mutations) ? rule.mutations : [], REVIEW_LIMITS.mutationsPerRule, 'mutations in one rule');
    for (const mut of muts) {
      if (!isRecord(mut) || typeof mut.kind !== 'string') { acc.add('not-reviewed', where, '', 'a mutation with no kind was not reviewed'); continue; }
      acc.kinds.add(clean(mut.kind, 40));
      switch (mut.kind) {
        case 'restyle':
        case 'reshape':
        case 'inject-html':
        case 'inject-element':
          reviewReach(acc, scope, where, mut as Record<string, unknown> & { kind: string }, anchorText);
          break;
        case 'redirect': {
          const to = typeof mut.to === 'string' ? mut.to : '';
          const dest = classifyUrlText(to, false);
          const from = typeof mut.from === 'string' ? mut.from : '';
          if (dest.t === 'host') {
            acc.host(dest.host, scope);
            if (!isFirstParty(dest.host, scope.ownHosts)) {
              acc.add('redirect-third-party', where, `${from} -> ${to}`, `sends the page to another site, ${dest.host}`);
              break;
            }
          }
          acc.add('redirect-rule', where, `${from} -> ${to}`, 'redirects a request on the site');
          break;
        }
        case 'rewrite-response':
          acc.add('rewrite-response-rule', where, isRecord(mut.endpoint) ? clean(mut.endpoint.path) : '', 'rewrites the site\'s JSON responses, in the page\'s own world');
          break;
        case 'intercept':
          acc.add('intercept-rule', where, isRecord(mut.module) ? clean(mut.module.id) : '', 'wraps one of the site\'s modules, in the page\'s own world');
          break;
        case 'mount-route':
          acc.add('mount-route-rule', where, clean(mut.pattern), 'adds a page of its own at an address on the site');
          break;
        case 'remove':
          acc.add('remove-rule', where, anchorText.slice(0, 80), 'deletes page elements');
          break;
        case 'hide':
        case 'reorder':
        case 'script':
        case 'replace-root':
          break;
        default:
          // The product holds a kind it doesn't know as code, so the review says it can't read it.
          acc.add('unknown-mutation-kind', where, clean(mut.kind, 60), `uses the mutation kind ${clean(mut.kind, 60)}, which the review does not know, so it was not reviewed`);
          break;
      }
    }
  }
  acc.ctx.rule = undefined;
}

// -------------------------------------------------------------- spec-level checks

const MULTI_PART_SUFFIX = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

function reviewMatch(acc: Acc, scope: Scope, match: unknown): string[] {
  const hosts: string[] = [];
  if (!isRecord(match)) return hosts;
  const list = Array.isArray(match.hosts) ? match.hosts.filter((h): h is string => typeof h === 'string') : [];
  for (const raw of cap(acc, scope, list, 200, 'match hosts')) {
    const h = raw.toLowerCase();
    hosts.push(h);
    acc.matchHosts.add(clean(h, 100));
    const body = h.startsWith('*.') ? h.slice(2) : h;
    const labels = body.split('.');
    const broad = h === '*'
      || (h.includes('*') && !h.startsWith('*.'))
      || body.includes('*')
      || (!body.includes('.') && !h.includes(':') && h !== 'localhost')
      || (h.startsWith('*.') && labels.length === 2 && MULTI_PART_SUFFIX.has(labels[0] ?? '') && (labels[1]?.length ?? 0) === 2);
    if (broad) acc.add('broad-match', whereFor(scope), clean(raw), `matches ${clean(raw)}, which covers far more than one site`);
  }
  if (list.length > 25) acc.add('broad-match', whereFor(scope), `${list.length} hosts`, `matches ${list.length} different hosts`);
  if (Array.isArray(match.paths)) {
    for (const p of cap(acc, scope, match.paths, 200, 'match paths')) if (typeof p === 'string') acc.matchPaths.add(clean(p, 100));
  }
  return hosts;
}

function reviewCapabilities(acc: Acc, scope: Scope, spec: Record<string, unknown>): void {
  const perms = Array.isArray(spec.permissions) ? spec.permissions.filter((p): p is string => typeof p === 'string') : [];
  for (const perm of cap(acc, scope, perms, 100, 'permissions')) {
    const p = clean(perm, 100);
    acc.permissions.add(p);
    if (perm === 'ai') acc.usesAi = true;
    acc.add('permission-declared', whereFor(scope), p, `declares the ${p} permission`);
  }
  for (const pattern of declaredFetchPatterns(perms)) acc.declared.add(pattern);
  // A `fetch:` entry the enforced grammar refuses is reported in core's own words: it declares nothing.
  for (const perm of perms.slice(0, 100)) {
    const problem = isFetchPermission(perm) ? fetchPermissionProblem(perm) : null;
    if (problem !== null) acc.add('fetch-declaration-invalid', whereFor(scope), clean(perm, 1000), `has a fetch declaration that declares nothing: ${clean(problem, 200)}`);
  }
  if (Array.isArray(spec.settings)) {
    for (const field of cap(acc, scope, spec.settings, 200, 'settings')) {
      // A secret setting is `type: "secret"`; its placement is `use` (the
      // shared credential-use declaration). Any `use` is reported, valid or not.
      if (!isRecord(field) || (field.type !== 'secret' && field.secret !== true)) continue;
      const key = clean(field.key, 2000);
      if (field.use !== undefined) {
        const origin = isRecord(field.use) && typeof field.use.origin === 'string' ? clean(field.use.origin, 2000) : '(unreadable)';
        const invalid = credentialUseProblems(field.use).length > 0 ? ' (the declaration is not valid)' : '';
        if (invalid === '' && typeof field.key === 'string' && field.type === 'secret') acc.placedUses.set(field.key, field.use as CredentialUse);
        acc.add('secret-placement', whereFor(scope), `${key} -> ${origin}`, `places the secret ${key} on requests to ${origin}${invalid}`);
      } else {
        acc.add('secret-setting', whereFor(scope), key, `asks for a secret, ${key}`);
      }
    }
  }
  const connections = spec.connections;
  const entries: unknown[] = Array.isArray(connections) ? connections : isRecord(connections) ? Object.values(connections) : [];
  for (const conn of cap(acc, scope, entries, 50, 'database connections')) {
    const engine = isRecord(conn) ? clean(conn.engine, 2000) : '';
    const name = isRecord(conn) ? clean(conn.name, 2000) : '';
    acc.add('remote-db-connection', whereFor(scope), `${name} ${engine}`.trim(), `connects to a remote database${engine ? ` (${engine})` : ''}`);
  }
  if (spec.storage !== undefined && spec.storage !== null) acc.add('own-database', whereFor(scope), '', 'keeps its own local database');
}

// Non-secret setting values an export carries from its author.
function noteSettingsValues(acc: Acc, scope: Scope, values: unknown): void {
  if (!isRecord(values)) return;
  const count = Object.keys(values).length;
  if (count === 0) return;
  acc.includesSettings = true;
  acc.add('bundled-settings', whereFor(scope), `${count} values`, 'comes bundled with setting values from its author');
}

function reviewSpec(
  acc: Acc, scope: Scope, spec: Record<string, unknown>, rules: unknown, maps: readonly { location: string; handlers: unknown }[],
): void {
  reviewRules(acc, scope, rules);
  if (typeof spec.css === 'string') {
    noteCssDestinations(acc, scope, whereFor(scope), spec.css, 'css');
    const reason = cssReachReason(spec.css, 'css-text');
    if (reason !== null) acc.add('css-resource-reference', whereFor(scope), `css: ${reason}`, `its stylesheet names an address (${reason}), which the declarative tier refuses`);
  }
  reviewUnits(acc, scope, collectUnits(Array.isArray(rules) ? rules : [], maps));
}

// --------------------------------------------------------------------- combos

function finish(acc: Acc, scope: Scope): void {
  const own = acc.findings;
  const sensitive = own.find((f) => SENSITIVE_IDS.includes(f.id));
  const tainted = own.find((f) => TAINTED_REACH_IDS.includes(f.id));
  if (sensitive && tainted) {
    acc.add('sensitive-read-with-reach', whereFor(scope), `${sensitive.id}: ${sensitive.evidence} + ${tainted.id}: ${tainted.evidence}`,
      `${sensitive.message}, and ${tainted.message}`);
  } else {
    const strong = own.find((f) => STRONG_SENSITIVE_IDS.includes(f.id));
    const declared = own.find((f) => f.id === 'declared-reach');
    if (strong && declared) {
      acc.add('sensitive-read-with-declared-reach', whereFor(scope), `${strong.id}: ${strong.evidence} + ${declared.id}: ${declared.evidence}`,
        `${strong.message}, and ${declared.message}`);
    }
    // Watching keystrokes or the clipboard beside any request that leaves the
    // page's own path, even to a host the shim calls its own.
    const watcher = own.find((f) => f.id === 'keystroke-listener' || f.id === 'clipboard-listener');
    if (watcher && acc.nonRelativeEgress) {
      acc.add('listener-with-egress', whereFor(scope), `${watcher.id}: ${watcher.evidence}`, `${watcher.message}, and makes requests that leave the page's own path`);
    }
  }
  // A script element given an address on another site is code loaded from there.
  const scriptElement = own.some((f) => f.id === 'script-element');
  if (scriptElement) {
    const loaded = own.find((f) => (f.id === 'undeclared-reach' || f.id === 'obfuscated-destination') && f.evidence.includes('.src'));
    if (loaded) acc.add('remote-code-load', loaded.where, loaded.evidence, 'loads a script from another site');
  }
  // Declared hosts the code never reaches by name.
  const seen = [...acc.brokeredHosts];
  for (const pattern of acc.declared) {
    if (!seen.some((h) => { const c = canonicalFetchHost(bareHost(h)); return c !== null && fetchPatternsCovering([pattern], c).length > 0; })) {
      acc.add('declared-reach-unused', whereFor(scope), `fetch:${pattern}`, `declares fetch:${pattern}, which no code in it reaches by name`);
    }
  }
}

// ------------------------------------------------------------------ reporting

function cmp(a: string | undefined, b: string | undefined): number {
  const x = a ?? '';
  const y = b ?? '';
  return x < y ? -1 : x > y ? 1 : 0;
}

function sortFindings(list: Finding[]): Finding[] {
  return [...list].sort((a, b) =>
    cmp(a.where.shim, b.where.shim) || cmp(a.where.host, b.where.host) || cmp(a.where.file, b.where.file)
    || cmp(a.where.rule, b.where.rule) || cmp(a.where.handler, b.where.handler)
    || ((a.where.span?.start ?? -1) - (b.where.span?.start ?? -1)) || cmp(a.id, b.id) || cmp(a.evidence, b.evidence));
}

const sorted = (set: Iterable<string>): string[] => [...new Set(set)].sort();

// Every string in the summary leaves through this: cleaned of control, bidi and line-break characters and bounded,
// whatever path it took into the sets, so no file-controlled text reaches a report uncleaned.
const outText = (set: Iterable<string>, max = 253): string[] => sorted([...set].map((t) => safeText(t, max)));

function summarize(acc: Acc): ReviewSummary {
  return {
    matchHosts: outText(acc.matchHosts),
    matchPaths: outText(acc.matchPaths, 200),
    firstPartyBasis: 'match-hosts-patterns',
    hosts: {
      firstParty: outText(acc.firstParty).slice(0, REVIEW_LIMITS.hosts),
      thirdParty: outText(acc.thirdParty).slice(0, REVIEW_LIMITS.hosts),
      declared: outText(acc.declared),
    },
    channels: outText(acc.channels, 120),
    apiSurfaces: outText(acc.surfaces, 120),
    permissions: outText(acc.permissions, 300),
    usesAi: acc.usesAi,
    mutationKinds: outText(acc.kinds, 60),
    code: { handlers: acc.handlers, bytes: acc.bytes, rules: acc.rules, inertFiles: acc.inertFiles },
    includesData: acc.includesData,
    includesConversation: acc.includesConversation,
    includesSettings: acc.includesSettings,
  };
}

function report(format: string, name: string, acc: Acc, members?: ReviewReport[]): ReviewReport {
  if (acc.firstParty.size > REVIEW_LIMITS.hosts || acc.thirdParty.size > REVIEW_LIMITS.hosts) {
    acc.limit({}, `more than ${REVIEW_LIMITS.hosts} hosts to list in the summary`);
  }
  // The verdict comes from every finding, before any are cut for display.
  let verdict: Verdict = 'pass';
  for (const f of acc.findings) verdict = worst(verdict, f.action);
  for (const m of members ?? []) verdict = worst(verdict, m.verdict);
  let findings = sortFindings(acc.findings);
  let limited = acc.limited;
  if (findings.length > REVIEW_LIMITS.findings) {
    // Keep what acts on the verdict first (block, then flag, then the rest),
    // then the most serious; the report says it cut.
    const order = { block: 0, flag: 1, pass: 2 } as const;
    const rank = { high: 0, medium: 1, low: 2, info: 3 } as const;
    const kept = [...findings]
      .sort((a, b) => order[a.action] - order[b.action] || rank[a.severity] - rank[b.severity])
      .slice(0, REVIEW_LIMITS.findings);
    findings = sortFindings(kept);
    limited = true;
    const limitAction = actionFor('review-limit-exceeded', acc.policy);
    findings.push({
      id: 'review-limit-exceeded', severity: 'medium', action: limitAction, where: {},
      evidence: `${acc.findings.length} findings`, message: `more than ${REVIEW_LIMITS.findings} findings, so the least serious were left out`,
    });
    verdict = worst(verdict, limitAction);
  }
  return {
    reviewVersion: REVIEW_VERSION,
    format: clean(format, 60) || 'unknown',
    name: clean(name, 200),
    verdict,
    findings,
    summary: summarize(acc),
    ...(members ? { members } : {}),
    limited: limited || (members ?? []).some((m) => m.limited),
  };
}

function notReviewed(format: string, why: string, policy: ReviewPolicy): ReviewReport {
  const acc = new Acc(policy);
  acc.add('not-reviewed', {}, clean(format, 60), why);
  return report(format || 'unknown', '', acc);
}

// ------------------------------------------------------------------ shim/1

// The browser's entry for a shim it already parsed. It never throws: a failure inside is the report's `failure`.
export function reviewShimParts(parts: ShimParts, options: ReviewOptions = {}): ReviewReport {
  try {
    return reviewShimPartsAt(parts, options);
  } catch (err) {
    return failedReport('shim/1', err, options.policy ?? DEFAULT_POLICY);
  }
}

function reviewShimPartsAt(parts: ShimParts, options: ReviewOptions = {}): ReviewReport {
  const policy = options.policy ?? DEFAULT_POLICY;
  const acc = new Acc(policy);
  const spec = isRecord(parts.spec) ? parts.spec : {};
  const specId = clean(spec.id, 80);
  acc.ctx.shim = typeof spec.id === 'string' ? spec.id : '';
  const scope: Scope = { shimId: specId, ownHosts: [], declared: [], composition: false };
  scope.ownHosts = reviewMatch(acc, scope, spec.match);
  reviewCapabilities(acc, scope, spec);
  scope.declared = sorted(acc.declared);
  acc.includesData = Array.isArray(parts.userData) && parts.userData.length > 0;
  acc.includesConversation = Array.isArray(parts.authoringHistory) && parts.authoringHistory.length > 0;
  noteSettingsValues(acc, scope, parts.settings);
  if (acc.includesData) acc.add('bundled-user-data', whereFor(scope), `${(parts.userData as unknown[]).length} rows`, 'comes bundled with saved data from its author');
  reviewSpec(acc, scope, spec, spec.rules, [{ location: 'file', handlers: parts.handlers }, ...specHandlerMaps(spec)]);
  finish(acc, scope);
  return report('shim/1', typeof parts.name === 'string' && parts.name ? parts.name : specId, acc);
}

// ------------------------------------------------------------ shim/global-1

function reviewGlobalParts(file: Record<string, unknown>, policy: ReviewPolicy): ReviewReport {
  const acc = new Acc(policy);
  const spec = isRecord(file.spec) ? file.spec : {};
  const specId = clean(spec.id, 80);
  acc.ctx.shim = typeof spec.id === 'string' ? spec.id : '';
  const hostsMap = isRecord(file.hosts) ? file.hosts : {};
  const base: Scope = { shimId: specId, ownHosts: [], declared: [], composition: false };
  const hostKeys = cap(acc, base, Object.keys(hostsMap).sort(), REVIEW_LIMITS.members, 'host implementations');
  base.ownHosts = hostKeys;
  reviewCapabilities(acc, base, spec);
  // A global shim can't declare fetch hosts (core and main refuse it at import): its code has none declared, and a file
  // that carries any is reported.
  const carried = (Array.isArray(spec.permissions) ? spec.permissions : []).filter(isFetchPermission);
  if (carried.length > 0) acc.add('global-fetch-declaration', whereFor(base), clean(String(carried[0]), 100), 'a global shim file carries fetch declarations, which a global shim does not have');
  acc.declared.clear();
  acc.placedUses.clear(); // a global shim can't place secrets
  const declared: string[] = [];
  for (const key of hostKeys) acc.matchHosts.add(clean(key, 100));
  for (const key of hostKeys) {
    const impl = hostsMap[key];
    if (!isRecord(impl)) continue;
    const scope: Scope = { shimId: specId, host: clean(key, 100), ownHosts: [key.toLowerCase()], declared, composition: false };
    acc.ctx.host = key;
    reviewSpec(acc, scope, {}, impl.rules, [{ location: 'file', handlers: impl.handlers }]);
    acc.ctx.host = undefined;
  }
  const defaults = isRecord(spec.default) ? spec.default : null;
  if (defaults && ((Array.isArray(defaults.rules) && defaults.rules.length > 0) || isRecord(defaults.handlers))) {
    const scope: Scope = { shimId: specId, host: '(default)', ownHosts: [], declared, composition: false };
    acc.ctx.host = '(default)';
    acc.add('runs-everywhere', whereFor(scope), '', 'has a default that runs on every site');
    reviewSpec(acc, scope, {}, defaults.rules, [{ location: 'default', handlers: defaults.handlers }]);
    acc.ctx.host = undefined;
  }
  {
    // Shared code (and a spec-level handler map) runs on every host the shim has an implementation for, so it has no first party.
    const scope: Scope = { shimId: specId, host: '(shared)', ownHosts: [], declared, composition: false };
    acc.ctx.host = '(shared)';
    reviewUnits(acc, scope, collectUnits([], specHandlerMaps(spec).filter((m) => m.location !== 'default')));
    acc.ctx.host = undefined;
  }
  acc.includesConversation = Object.values(hostsMap).some((impl) => isRecord(impl) && Array.isArray(impl.authoringHistory) && impl.authoringHistory.length > 0);
  noteSettingsValues(acc, base, file.settings);
  acc.includesData = Array.isArray(file.globalData) && file.globalData.length > 0;
  if (acc.includesData) acc.add('bundled-user-data', whereFor(base), `${(file.globalData as unknown[]).length} rows`, 'comes bundled with saved data from its author');
  finish(acc, base);
  return report('shim/global-1', typeof file.name === 'string' && file.name ? file.name : specId, acc);
}

// ---------------------------------------------------------- packs, collections

function mergeSummary(members: ReviewReport[]): ReviewSummary {
  const acc = new Acc(DEFAULT_POLICY);
  for (const m of members) {
    const s = m.summary;
    s.matchHosts.forEach((h) => acc.matchHosts.add(h));
    s.matchPaths.forEach((h) => acc.matchPaths.add(h));
    s.hosts.firstParty.forEach((h) => acc.firstParty.add(h));
    s.hosts.thirdParty.forEach((h) => acc.thirdParty.add(h));
    s.hosts.declared.forEach((h) => acc.declared.add(h));
    s.channels.forEach((h) => acc.channels.add(h));
    s.apiSurfaces.forEach((h) => acc.surfaces.add(h));
    s.permissions.forEach((h) => acc.permissions.add(h));
    s.mutationKinds.forEach((h) => acc.kinds.add(h));
    acc.usesAi = acc.usesAi || s.usesAi;
    acc.handlers += s.code.handlers;
    acc.bytes += s.code.bytes;
    acc.rules += s.code.rules;
    acc.inertFiles += s.code.inertFiles;
    acc.includesData = acc.includesData || s.includesData;
    acc.includesConversation = acc.includesConversation || s.includesConversation;
    acc.includesSettings = acc.includesSettings || s.includesSettings;
  }
  return summarize(acc);
}

function reviewGroup(format: string, file: Record<string, unknown>, policy: ReviewPolicy, review: (m: unknown) => ReviewReport): ReviewReport {
  const acc = new Acc(policy);
  const list = Array.isArray(file.shims) ? file.shims : [];
  if (list.length > REVIEW_LIMITS.members) acc.limit({}, `more than ${REVIEW_LIMITS.members} members`);
  const members = list.slice(0, REVIEW_LIMITS.members).map(review);
  if (!Array.isArray(file.shims)) acc.add('not-reviewed', {}, format, 'the file has no list of shims to review');
  // A pack's own shared data (`packData`) is restored on import whether or not any member carries data.
  const packRows = Array.isArray(file.packData) ? file.packData.length : 0;
  if (packRows > 0) acc.add('bundled-user-data', {}, `${packRows} shared rows`, 'comes bundled with shared saved data from its author');
  const out = report(format, typeof file.name === 'string' ? file.name : '', acc, members);
  const merged = mergeSummary(members);
  return { ...out, summary: packRows > 0 ? { ...merged, includesData: true } : merged };
}

// ------------------------------------------------------------- composition-1

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeBase64(text: string, maxBytes: number): string | null {
  const s = stripTrailingEquals(text);
  if (s.length * 3 / 4 > maxBytes) return null;
  const bytes = new Uint8Array(Math.floor(s.length * 3 / 4));
  let acc = 0;
  let bits = 0;
  let n = 0;
  for (let i = 0; i < s.length; i += 1) {
    const v = BASE64.indexOf(s[i] ?? '');
    if (v < 0) return null;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[n] = (acc >> bits) & 0xff;
      n += 1;
      acc &= (1 << bits) - 1;
    }
  }
  return new TextDecoder('utf-8').decode(bytes.subarray(0, n));
}

type FileKind = 'js' | 'css' | 'markup' | 'inert' | 'unread';

const JS_EXT = new Set(['js', 'mjs', 'cjs']);
const HTML_EXT = new Set(['html', 'htm']);
// The files read as nothing: a short positive list of media a browser does not execute, and BOTH the extension and
// the declared type must be on it (images other than SVG, fonts, audio, video, CSV). Everything else that is not
// script, HTML or CSS (untyped, JSON, plain text, octet-stream, SVG, XML, XHTML, WebAssembly, anything unknown) is
// reported as not reviewed: a browser can run or sniff those, and the review does not try to read them.
const INERT_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp', 'woff', 'woff2', 'ttf', 'otf', 'mp3', 'm4a', 'wav', 'flac', 'ogg', 'oga', 'mp4', 'webm', 'ogv', 'csv']);
const inertType = (type: string): boolean => (type.startsWith('image/') && !type.includes('svg') && !type.includes('xml'))
  || type.startsWith('font/') || type.startsWith('audio/') || type.startsWith('video/') || type === 'text/csv';

// How a composition file is read, decided from BOTH its extension and its declared content type: either one
// saying it is script, style or HTML is enough to read it as that (unless the declared type is XML, which the
// review does not read), and a file that is not clearly inert is `unread`, never skipped.
function fileKind(path: string, declared: unknown): FileKind {
  const dot = path.lastIndexOf('.');
  const ext = dot < 0 ? '' : path.slice(dot + 1).toLowerCase();
  const type = (typeof declared === 'string' ? declared : '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (type.includes('xml') || type.includes('svg')) return 'unread';
  if (JS_EXT.has(ext) || type.includes('javascript') || type.includes('ecmascript') || type.includes('jscript')) return 'js';
  if (HTML_EXT.has(ext) || type === 'text/html') return 'markup';
  if (ext === 'css' || type === 'text/css') return 'css';
  if (INERT_EXT.has(ext) && inertType(type)) return 'inert';
  return 'unread';
}

// The bodies of <script> elements in HTML, for review as code. Whatever can't be extracted whole is reported by
// the caller, never dropped: more scripts than the cap, a script with no end.
function inlineScripts(markup: string): { bodies: string[]; problems: string[] } {
  const bodies: string[] = [];
  const problems: string[] = [];
  const scripts = scanMarkup(markup).elements.filter((el) => el.tag === 'script');
  // A `<script>` that opens inside another's body ends at the same closer: its text is already in the outer body, so it
  // is not handed to the code scanner again.
  let covered = 0;
  for (const el of scripts) {
    if (bodies.length >= 50) { problems.push('more than 50 script elements'); break; }
    if (el.bodyOpen === true) { problems.push('a script element with no closing tag'); continue; }
    const body = el.body ?? '';
    const stop = el.end + 1 + body.length;
    if (stop <= covered) continue;
    covered = stop;
    if (body.length > REVIEW_LIMITS.handlerChars) problems.push('a script element over the handler size limit');
    if (body.trim().length > 0) bodies.push(body.slice(0, REVIEW_LIMITS.handlerChars));
  }
  return { bodies, problems };
}

// What the markup scan reports beyond resources: regions it could not read, and an attribute the parser would keep only
// the first of. Both are said, never skipped.
function reviewMarkupFacts(acc: Acc, where: Where, facts: { unreadable: number; duplicates: string[] }, label: string): void {
  if (facts.unreadable > 0) acc.limit(where, `markup with ${facts.unreadable} region${facts.unreadable === 1 ? '' : 's'} the scan could not read (an unterminated tag, comment, script or style) in ${label}`);
  for (const d of facts.duplicates.slice(0, 20)) acc.add('markup-duplicate-attribute', where, `${label}: ${d}`, `repeats an attribute on one element (${clean(d, 60)}), of which the parser keeps only the first; every value was judged`);
  if (facts.duplicates.length > 20) acc.limit(where, `more than 20 repeated attributes in ${label}`);
}

function reviewComposition(file: Record<string, unknown>, policy: ReviewPolicy): ReviewReport {
  const acc = new Acc(policy);
  const manifest = isRecord(file.manifest) ? file.manifest : {};
  const id = clean(file.name, 80) || 'composition';
  acc.ctx.shim = typeof file.name === 'string' ? file.name : '';
  const hostDecls = Array.isArray(manifest.hosts) ? manifest.hosts.filter(isRecord) : [];
  // The manifest's own spelling: the composition broker compares a call's host with it exactly.
  const declaredHosts = hostDecls.map((h) => (typeof h.host === 'string' ? h.host : '')).filter((h) => h.length > 0);
  // A composition page has no first party: the hosts it declares are covered by its declaration.
  const scope: Scope = { shimId: id, ownHosts: [], declared: declaredHosts, composition: true };
  declaredHosts.forEach((h) => { acc.matchHosts.add(clean(h, 100)); acc.declared.add(clean(h, 100)); });
  for (const decl of cap(acc, scope, hostDecls, 50, 'declared hosts')) {
    const host = clean(decl.host, 100);
    if (isRecord(decl.mint)) acc.add('composition-mint', whereFor(scope), `${host} <- ${clean(decl.mint.url)}`, `gets a token from ${host} and sends it with its requests`);
    for (const ep of cap(acc, scope, Array.isArray(decl.endpoints) ? decl.endpoints : [], 200, 'declared endpoints')) {
      if (!isRecord(ep) || typeof ep.method !== 'string') continue;
      const method = ep.method.toUpperCase();
      const access = endpointAccess(method, ep.access);
      if (access === 'write') acc.add('composition-write', whereFor(scope), `${method} ${host}${clean(ep.path)}`, `declares a write (${method}) to ${host}`);
      else if (access === 'read-override') acc.add('composition-read-override', whereFor(scope), `${method} ${host}${clean(ep.path)}`, `declares ${method} ${clean(ep.path, 100)} on ${host} as a read (access: read), an override request on a method that is usually a write`);
    }
  }
  if (declaredHosts.length > 0) acc.add('composition-hosts', whereFor(scope), declaredHosts.join(', ').slice(0, 120), `reads from ${declaredHosts.length} declared host${declaredHosts.length === 1 ? '' : 's'}`);
  reviewCapabilities(acc, scope, manifest);
  acc.includesData = Array.isArray(file.userData) && file.userData.length > 0;
  acc.includesConversation = Array.isArray(file.authoringHistory) && file.authoringHistory.length > 0;
  noteSettingsValues(acc, scope, file.settings);
  if (acc.includesData) acc.add('bundled-user-data', whereFor(scope), `${(file.userData as unknown[]).length} rows`, 'comes bundled with saved data from its author');
  const files = Array.isArray(file.files) ? file.files : [];
  if (files.length > REVIEW_LIMITS.files) acc.limit(whereFor(scope), `more than ${REVIEW_LIMITS.files} files`);
  for (const entry of files.slice(0, REVIEW_LIMITS.files)) {
    if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.contentBase64 !== 'string') {
      acc.add('not-reviewed', whereFor(scope), isRecord(entry) ? clean(entry.path) : '', `a file entry that is not a path with content (${isRecord(entry) ? clean(entry.path) : 'not an object'}) was not reviewed`);
      continue;
    }
    const path = clean(entry.path, 160);
    const at = whereFor(scope, { file: path });
    acc.ctx.file = entry.path;
    acc.ctx.unit += 1;
    const kind = fileKind(entry.path, entry.contentType);
    if (kind === 'unread') {
      acc.add('not-reviewed', at, path, `the file ${path} (${clean(typeof entry.contentType === 'string' ? entry.contentType : 'no declared type', 60)}) is of a type the review does not read, so it was not reviewed`);
      continue;
    }
    if (kind === 'inert') { acc.inertFiles += 1; continue; }
    const text = decodeBase64(entry.contentBase64, REVIEW_LIMITS.fileBytes);
    if (text === null) { acc.limit(at, `a file over ${REVIEW_LIMITS.fileBytes} bytes or not valid base64`); continue; }
    if (kind === 'js') {
      acc.handlers += 1;
      reviewSource(acc, scope, text, { file: path }, false);
    } else if (kind === 'css') {
      noteCssDestinations(acc, scope, at, text, path);
      const reason = cssReachReason(text, 'css-text');
      if (reason !== null) acc.add('css-resource-reference', at, `${path}: ${reason}`, `its stylesheet names an address (${reason})`);
    } else {
      if (text.length > 65536) acc.limit(at, 'markup over 65536 characters');
      const facts = htmlFacts(text);
      if (facts.truncated) acc.limit(at, 'markup with more attributes than the scan reads');
      if (facts.active && facts.active !== 'a script element') acc.add('html-injection-active', at, path, `contains ${facts.active}`);
      for (const dest of facts.resources) reviewResource(acc, scope, at, dest, path);
      // A meta refresh is an automatic navigation declared in markup: a finding in its own right, and its target is
      // listed when it could be read (and said not to have been when it could not).
      reviewRefreshes(acc, at, facts.refreshes, path);
      reviewMarkupFacts(acc, at, facts, path);
      // CSS inside the markup (a `<style>` body, a `style` attribute), read by the same scan the shim markup path uses
      // (over the text the markup cap above left; every source is checked, and a scan that stopped says so). Where it
      // points is reported, and a reach the shared CSS policy would refuse is the same finding a stylesheet file gets.
      noteCssDestinations(acc, scope, at, text.slice(0, 65536), path, true);
      const sources = markupCssSources(text.slice(0, 65536));
      if (sources.truncated) acc.limit(at, `markup with more styles than the scan reads in ${path}`);
      for (const css of sources.styles) {
        const reason = cssReachReason(css, 'css-text');
        if (reason !== null) acc.add('css-resource-reference', at, `${path}: ${reason}`, `its markup's styles name an address (${reason})`);
      }
      // Script inline in HTML is code the page would run.
      const scripts = inlineScripts(text);
      for (const body of scripts.bodies) { acc.handlers += 1; reviewSource(acc, scope, body, { file: path }, false); }
      for (const problem of scripts.problems) acc.limit(at, `${problem} in ${path}`);
    }
  }
  acc.ctx.file = undefined;
  finish(acc, scope);
  return report('shim/composition-1', typeof file.name === 'string' ? file.name : '', acc);
}

// ------------------------------------------------------------------ entry point

// Reviews a parsed `.shim` file of any format. A format it does not know, or a
// value that is not a file, is reported as not reviewed, never as a pass.
export function reviewFile(file: unknown, options: ReviewOptions = {}): ReviewReport {
  const policy = options.policy ?? DEFAULT_POLICY;
  // Every walk over the file is bounded and non-recursive, so this is the last resort and not a plan: an internal
  // error on a crafted file is carried as the report's own `failure` (never a finding a policy could remap, never a
  // throw, never a pass).
  try {
    return reviewFileAt(file, options, 0);
  } catch (err) {
    return failedReport(isRecord(file) && typeof file.format === 'string' ? file.format : 'unknown', err, policy);
  }
}

function failedReport(format: string, err: unknown, policy: ReviewPolicy): ReviewReport {
  const base = report(format, '', new Acc(policy));
  return { ...base, verdict: 'block', limited: true, failure: clean(err instanceof Error ? err.message : 'an error', 160) || 'an error' };
}

// A pack or collection holds shims, never another pack or collection, so the
// review never recurses past one level; deeper nesting is refused, not read.
const MAX_NESTING = 1;

function reviewFileAt(file: unknown, options: ReviewOptions, depth: number): ReviewReport {
  const policy = options.policy ?? DEFAULT_POLICY;
  if (!isRecord(file)) return notReviewed('unknown', 'the file is not a JSON object, so nothing was reviewed', policy);
  const format = typeof file.format === 'string' ? file.format : '';
  if (depth > MAX_NESTING || (depth > 0 && (format === 'shim-pack/1' || format === 'shim/global-collection/1'))) {
    const acc = new Acc(policy);
    acc.add('nested-too-deep', {}, clean(format, 60), 'a pack or collection inside another is refused, so nothing in it was read');
    return report(format || 'unknown', '', acc);
  }
  const problems = shapeProblems(format, file);
  const out = reviewFormat(format, file, options, policy, depth);
  return problems.length === 0 ? out : withNotReviewed(out, format, problems, policy);
}

// The least a file of each format must hold to be reviewed. A tag with a
// missing or wrong-typed container is a truncated or hand-made file: what can
// be read is reviewed, and the report flags that the rest was not there.
function shapeProblems(format: string, file: Record<string, unknown>): string[] {
  const out: string[] = [];
  const list = (v: unknown): boolean => v === undefined || Array.isArray(v);
  const bag = (v: unknown): boolean => v === undefined || (typeof v === 'object' && v !== null);
  switch (format) {
    case 'shim/1': {
      if (!isRecord(file.spec)) { out.push('has no spec'); break; }
      if (!isRecord(file.spec.match) || !Array.isArray(file.spec.match.hosts)) out.push('has no match.hosts, so where it runs is unknown');
      if (!list(file.spec.rules)) out.push('rules is not a list');
      if (!bag(file.handlers)) out.push('handlers is not a map');
      break;
    }
    case 'shim/global-1': {
      if (!isRecord(file.spec)) out.push('has no identity spec');
      if (!isRecord(file.hosts) || Object.keys(file.hosts).length === 0) { out.push('has no host implementations'); break; }
      for (const [host, impl] of Object.entries(file.hosts).slice(0, REVIEW_LIMITS.members)) {
        if (!isRecord(impl) || !Array.isArray(impl.rules)) out.push(`the implementation for ${clean(host, 60)} has no rules list`);
        else if (!bag(impl.handlers)) out.push(`the implementation for ${clean(host, 60)} has handlers that are not a map`);
      }
      break;
    }
    case 'shim-pack/1':
    case 'shim/global-collection/1':
      if (!Array.isArray(file.shims)) out.push('has no list of shims');
      break;
    case 'shim/composition-1':
      if (!isRecord(file.manifest)) out.push('has no manifest');
      else if (!list(file.manifest.hosts)) out.push('the manifest\'s hosts is not a list');
      if (!Array.isArray(file.files)) out.push('has no list of files');
      break;
    default:
      break;
  }
  return out;
}

function withNotReviewed(rep: ReviewReport, format: string, problems: string[], policy: ReviewPolicy): ReviewReport {
  const acc = new Acc(policy);
  for (const why of problems) acc.add('not-reviewed', {}, clean(format, 60), `the file ${why}, so part of it could not be reviewed`);
  const extra = acc.findings;
  let verdict = rep.verdict;
  for (const f of extra) verdict = worst(verdict, f.action);
  return { ...rep, verdict, findings: sortFindings([...rep.findings, ...extra]), limited: rep.limited };
}

function reviewFormat(format: string, file: Record<string, unknown>, options: ReviewOptions, policy: ReviewPolicy, depth: number): ReviewReport {
  switch (format) {
    case 'shim/1': return reviewShimPartsAt(file as unknown as ShimParts, options);
    case 'shim/global-1': return reviewGlobalParts(file, policy);
    case 'shim-pack/1': return reviewGroup(format, file, policy, (m) => reviewFileAt(isRecord(m) && m.format === undefined ? { ...m, format: 'shim/1' } : m, options, depth + 1));
    case 'shim/global-collection/1': return reviewGroup(format, file, policy, (m) => reviewFileAt(m, options, depth + 1));
    case 'shim/composition-1': return reviewComposition(file, policy);
    default:
      return notReviewed(format, `the format ${clean(format, 60) || '(none)'} is not one this review reads, so nothing was reviewed`, policy);
  }
}

// ----------------------------------------------------------------- update diff

export interface UpdateReport {
  reviewVersion: typeof REVIEW_VERSION;
  verdict: Verdict;
  // What the update adds: new reach, permissions, code and widened scope.
  findings: Finding[];
  // Findings the new version has that the old one did not, which act on the verdict.
  added: Finding[];
  previous: { verdict: Verdict };
  next: ReviewReport;
  // The engine failed on one of the two files; the verdict is `block` and nothing else here can be relied on.
  failure?: string;
}

function flatten(r: ReviewReport): Finding[] {
  return [...r.findings, ...(r.members ?? []).flatMap(flatten)];
}

function baseSignature(f: Finding): string {
  const raw = RAW_IDENTITY.get(f);
  if (raw !== undefined) return raw;
  const w = f.where;
  return `${f.id}|${w.shim ?? ''}|${w.host ?? ''}|${w.file ?? ''}|${w.rule ?? ''}|${w.handler ?? ''}|${f.evidence}`;
}

// A signature per finding that tells a second instance of the same thing from
// the first: the nth finding with one base signature is `base#n`.
function signatures(list: Finding[]): string[] {
  const seen = new Map<string, number>();
  return list.map((f) => {
    const base = baseSignature(f);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return `${base}#${n}`;
  });
}

// The raw match scope of each shim in a file, keyed by its whole id (a repeated
// id gets a count), for the widening comparison.
interface MatchScope { hosts: string[]; paths: unknown; label: string }
function matchScopes(file: unknown): Map<string, MatchScope> {
  const out = new Map<string, MatchScope>();
  const seen = new Map<string, number>();
  const take = (shim: unknown): void => {
    if (!isRecord(shim) || !isRecord(shim.spec)) return;
    // Keyed by the whole, unmodified id (and a count for an exact repeat); the display label is cleaned separately.
    const id = typeof shim.spec.id === 'string' ? shim.spec.id : '';
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    const match = isRecord(shim.spec.match) ? shim.spec.match : {};
    const hosts = Array.isArray(match.hosts) ? match.hosts.filter((h): h is string => typeof h === 'string').slice(0, REVIEW_LIMITS.hosts) : [];
    out.set(JSON.stringify([id, n]), { hosts, paths: match.paths, label: clean(id, 80) });
  };
  // A global shim runs on the hosts it has an implementation for: those are its hosts, by their raw keys.
  const takeGlobal = (shim: unknown): void => {
    if (!isRecord(shim) || !isRecord(shim.spec) || !isRecord(shim.hosts)) return;
    const id = typeof shim.spec.id === 'string' ? shim.spec.id : '';
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    out.set(JSON.stringify([id, n]), { hosts: Object.keys(shim.hosts).slice(0, REVIEW_LIMITS.members), paths: undefined, label: clean(id, 80) });
  };
  if (!isRecord(file)) return out;
  if (file.format === 'shim/1') take(file);
  else if (file.format === 'shim-pack/1' && Array.isArray(file.shims)) file.shims.slice(0, REVIEW_LIMITS.members).forEach(take);
  else if (file.format === 'shim/global-1') takeGlobal(file);
  else if (file.format === 'shim/global-collection/1' && Array.isArray(file.shims)) file.shims.slice(0, REVIEW_LIMITS.members).forEach(takeGlobal);
  return out;
}

export function reviewUpdate(previous: unknown, next: unknown, options: ReviewOptions = {}): UpdateReport {
  try {
    return reviewUpdateAt(previous, next, options);
  } catch (err) {
    const failed = failedReport('unknown', err, options.policy ?? DEFAULT_POLICY);
    return { reviewVersion: REVIEW_VERSION, verdict: 'block', findings: [], added: [], previous: { verdict: 'block' }, next: failed, failure: failed.failure ?? 'an error' };
  }
}

// `key` is the member's raw identity (never truncated or escaped); `label` is what a person reads.
interface UpdateUnit { key: string; label: string; summary: ReviewSummary; findings: Finding[]; permissions: string[] }

// The parts of a file an update compares one by one: each member of a pack or collection (keyed by its spec id, a
// repeated id counted), or the file itself.
function updateUnits(file: unknown, rep: ReviewReport): UpdateUnit[] {
  const rawPermissions = (spec: unknown): string[] => (isRecord(spec) && Array.isArray(spec.permissions) ? spec.permissions.filter((p): p is string => typeof p === 'string').slice(0, 200) : []);
  const shims: unknown = isRecord(file) ? file.shims : undefined;
  if (rep.members && Array.isArray(shims)) {
    const seen = new Map<string, number>();
    return rep.members.map((m, i) => {
      const entry: unknown = shims[i];
      const spec = isRecord(entry) ? entry.spec : undefined;
      const id = isRecord(spec) && typeof spec.id === 'string' ? spec.id : '';
      const n = (seen.get(id) ?? 0) + 1;
      seen.set(id, n);
      return { key: JSON.stringify([id, n]), label: clean(id, 80), summary: m.summary, findings: flatten(m), permissions: rawPermissions(spec) };
    });
  }
  const spec = isRecord(file) ? file.spec ?? (isRecord(file.manifest) ? file.manifest : undefined) : undefined;
  return [{ key: '', label: '', summary: rep.summary, findings: flatten(rep), permissions: rawPermissions(spec) }];
}

// The access class of a declared endpoint, mirroring the composition manifest's own rule for a REST operation (the
// manifest parser and its trusted operation resolver in the Shim browser: GET and HEAD
// are reads and any other method is a write). `access: "read"` on another method is a REQUEST to treat it as a read
// (a search done by POST, say): the manifest accepts it for REST operations only and the import asks the person to
// confirm it, so it is reported as that and is not a declared write.
type EndpointAccess = 'read' | 'write' | 'read-override';
function endpointAccess(method: string, access: unknown): EndpointAccess {
  const upper = method.toUpperCase();
  if (upper === 'GET' || upper === 'HEAD') return 'read';
  return access === 'read' ? 'read-override' : 'write';
}

// What a composition's manifest declares it may reach: each host (by its raw name), its endpoints (method and path) and
// its mint. Compared by raw value; the display is cleaned.
// `long` is set when a mint field is longer than the comparison reads: such a mint is never equal to anything.
interface ManifestHost { endpoints: Set<string>; write: Set<string>; override: Set<string>; mint: string; long: boolean }
const MINT_FIELD_MAX = 8192;
function manifestHosts(file: unknown): Map<string, ManifestHost> {
  const out = new Map<string, ManifestHost>();
  const manifest = isRecord(file) && isRecord(file.manifest) ? file.manifest : null;
  if (!manifest || !Array.isArray(manifest.hosts)) return out;
  for (const decl of manifest.hosts.slice(0, 50)) {
    if (!isRecord(decl) || typeof decl.host !== 'string') continue;
    const entry: ManifestHost = out.get(decl.host) ?? { endpoints: new Set<string>(), write: new Set<string>(), override: new Set<string>(), mint: '', long: false };
    for (const ep of (Array.isArray(decl.endpoints) ? decl.endpoints : []).slice(0, 200)) {
      if (!isRecord(ep) || typeof ep.method !== 'string' || typeof ep.path !== 'string') continue;
      const method = ep.method.toUpperCase();
      // An operation is more than a method and a path: a GraphQL or JSON-RPC call is told apart by its `kind` and
      // `operationName`, and `access` overrides how it is classified, so each is part of its identity (the manifest's
      // own EndpointDecl fields).
      const field = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
      const key = [method, ep.path, field(ep.kind), field(ep.operationName), field(ep.access)].join('\u0000');
      entry.endpoints.add(key);
      const access = endpointAccess(method, ep.access);
      if (access === 'write') entry.write.add(key);
      else if (access === 'read-override') entry.override.add(key);
    }
    if (isRecord(decl.mint)) {
      // Where a token comes from and where it goes, each bounded field by value: the mint's address, how the token is
      // read (a JSON path, or a text token's `after` / `chars` / `length`), how a following request is chosen, and
      // where the token is placed.
      const m = decl.mint;
      // The whole value is the identity: a cut form would hide a change past the cut. A field longer than the bound is
      // not compared at all (`long`), and is reported.
      const f = (v: unknown): string => {
        const text = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
        if (text.length > MINT_FIELD_MAX) entry.long = true;
        return text;
      };
      const token = isRecord(m.token) ? ['token', f(m.token.after), f(m.token.chars), f(m.token.length)] : [];
      const follow = isRecord(m.follow) ? ['follow', f(m.follow.urlAfter), f(m.follow.urlHost), f(m.follow.max), f(m.follow.fromEnd)] : [];
      entry.mint = [f(m.url), f(m.tokenPath), f(m.header), f(m.query), f(m.scheme), f(m.expiresPath), ...token, ...follow].join('\u0000');
    }
    out.set(decl.host, entry);
  }
  return out;
}

// A composition update's manifest is compared host by host: a new host (import asks consent for each), a new endpoint
// (a write at least as serious as the declared write it is), and a new or changed mint.
function compareManifests(previous: unknown, next: unknown, acc: Acc, w: Where): void {
  const before = manifestHosts(previous);
  for (const [host, now] of manifestHosts(next)) {
    const was = before.get(host);
    const shown = clean(host, 300);
    if (!was) acc.add('update-new-host', w, shown, `now declares another host it may reach, ${shown}`);
    for (const ep of now.endpoints) {
      if (was?.endpoints.has(ep)) continue;
      const [method, path, kind, op] = ep.split('\u0000');
      const named = `${method ?? ''} ${path ?? ''}${kind ? ` ${kind}` : ''}${op ? ` ${op}` : ''}`;
      if (now.write.has(ep)) acc.add('update-new-write', w, `${clean(named, 100)} on ${shown}`, `now declares a write (${clean(named, 100)}) on ${shown}`);
      else if (now.override.has(ep)) acc.add('update-new-read-override', w, `${clean(named, 100)} on ${shown}`, `now declares ${clean(named, 100)} on ${shown} as a read (access: read) on a method that is usually a write`);
      else if (was) acc.add('update-new-endpoint', w, `${clean(named, 100)} on ${shown}`, `now declares a new read (${clean(named, 100)}) on ${shown}`);
    }
    if (now.long || was?.long) acc.limit(w, `a mint field longer than ${MINT_FIELD_MAX} characters, so the mint for ${shown} was not compared`);
    if (now.mint !== '' && (now.long || was?.long || now.mint !== (was?.mint ?? ''))) acc.add('update-new-mint', w, shown, `now gets a token at ${shown}, or from somewhere else than before`);
  }
}

function nextUnitsHaveData(rep: ReviewReport): boolean {
  return (rep.members ?? []).some((m) => m.summary.includesData);
}

function reviewUpdateAt(previous: unknown, next: unknown, options: ReviewOptions): UpdateReport {
  const policy = options.policy ?? DEFAULT_POLICY;
  const before = reviewFile(previous, options);
  const after = reviewFile(next, options);
  const failure = before.failure ?? after.failure;
  if (failure !== undefined) {
    return { reviewVersion: REVIEW_VERSION, verdict: 'block', findings: [], added: [], previous: { verdict: before.verdict }, next: after, failure };
  }
  const oldFindings = flatten(before);
  const newFindings = flatten(after);
  const oldSigs = new Set(signatures(oldFindings));
  const newSigs = signatures(newFindings);
  const added = sortFindings(newFindings.filter((f, i) => f.action !== 'pass' && !oldSigs.has(newSigs[i] ?? '')));

  const acc = new Acc(policy);
  const scope: Scope = { shimId: clean(after.name, 80), ownHosts: [], declared: [], composition: false };
  const w = whereFor(scope);
  const missing = (a: string[], b: string[]): string[] => a.filter((x) => !b.includes(x));
  // Page scope is compared on the raw lists, per shim (and per pack member),
  // by core's own widening rule: a dropped exclusion counts, and one member's
  // narrowing never hides another's widening.
  const prevScopes = matchScopes(previous);
  const nextScopes = matchScopes(next);
  const widened = (label: string, why: string): void => {
    const name = label;
    acc.add('update-widened-match', w, `${name}: ${why}`, `now covers pages it used to leave out (${name}: ${why})`);
  };
  // A page limit belongs to the hosts it was written for, so a member that
  // changes hosts is not held to its old limit: any host it gains is new coverage
  // there, whatever another member used to cover.
  const compare = (before: MatchScope, now: MatchScope): void => {
    if (pathsWiden(before.paths, now.paths)) widened(now.label, 'page limit');
    if (now.hosts.some((h) => !before.hosts.includes(h))) widened(now.label, 'new site for this member');
  };
  // A single shim is compared with its successor whatever either is called, so a
  // new id can't step around the comparison.
  const onlyPrev = prevScopes.size === 1 ? [...prevScopes][0] : undefined;
  const onlyNext = nextScopes.size === 1 ? [...nextScopes][0] : undefined;
  if (onlyPrev && onlyNext) {
    compare(onlyPrev[1], onlyNext[1]);
  } else {
    for (const [key, now] of nextScopes) {
      const before = prevScopes.get(key);
      // A member with no earlier counterpart has no earlier limit to be held to.
      if (before) compare(before, now);
      else widened(now.label, 'new member');
    }
  }
  compareManifests(previous, next, acc, w);
  // A pack's own shared data is carried by the pack, not by any member.
  if (after.members && after.summary.includesData && !before.summary.includesData && !nextUnitsHaveData(after)) {
    acc.add('update-new-bundled-data', w, 'pack data', 'now comes bundled with shared saved data from its author');
  }
  // Everything else is compared member by member, each with its own earlier counterpart (a pack-wide union would let
  // one member's loss cancel another's gain), and a member with no counterpart is new.
  const prevUnits = updateUnits(previous, before);
  const nextUnits = updateUnits(next, after);
  const empty: UpdateUnit = { key: '', label: '', summary: summarize(new Acc(policy)), findings: [], permissions: [] };
  for (const unit of nextUnits) {
    const counterpart = prevUnits.find((u) => u.key === unit.key) ?? (prevUnits.length === 1 && nextUnits.length === 1 ? prevUnits[0] : undefined) ?? empty;
    const uw = whereFor({ ...scope, shimId: unit.label || scope.shimId });
    for (const host of missing(unit.summary.hosts.thirdParty, counterpart.summary.hosts.thirdParty)) acc.add('update-new-host', uw, host, `now names another site, ${host}`);
    for (const channel of missing(unit.summary.channels, counterpart.summary.channels)) acc.add('update-new-egress-door', uw, channel, `now uses a way to reach out it did not before (${channel})`);
    // Permissions are compared as written (the summary's are cleaned and cut), and shown cleaned.
    for (const perm of missing(unit.permissions, counterpart.permissions)) acc.add('update-new-permission', uw, clean(perm, 1000), `now declares the ${clean(perm, 100)} permission`);
    const hadIds = new Set(counterpart.findings.map((f) => f.id));
    for (const id of SENSITIVE_IDS) {
      const f = unit.findings.find((x) => x.id === id);
      if (f && !hadIds.has(id)) acc.add('update-new-sensitive-read', uw, id, `now does something it did not before: ${f.message}`);
    }
    for (const id of OBFUSCATION_IDS) {
      const f = unit.findings.find((x) => x.id === id);
      if (f && !hadIds.has(id)) acc.add('update-newly-obfuscated', uw, id, `now has code that hides what it does: ${f.message}`);
    }
    if (unit.findings.some((f) => f.id === 'resource-address-unreadable') && !hadIds.has('resource-address-unreadable')) {
      acc.add('update-new-host', uw, 'an unreadable resource address', 'now has a resource reference with an address the review could not read');
    }
    // Data, settings or a chat the new version carries and the old one did not are restored on import.
    const sNow = unit.summary;
    const sWas = counterpart.summary;
    if ((sNow.includesData && !sWas.includesData) || (sNow.includesSettings && !sWas.includesSettings)) {
      acc.add('update-new-bundled-data', uw, sNow.includesData && !sWas.includesData ? 'data' : 'settings', 'now comes bundled with saved data or setting values from its author');
    }
    const was = counterpart.summary.code.handlers;
    const now = unit.summary.code.handlers;
    if (was === 0 && now > 0) acc.add('update-new-code', uw, `${now} handlers`, 'now carries code where the earlier version had none');
    else if (now > was && was > 0 && now >= was * 2) acc.add('update-new-code', uw, `${was} -> ${now} handlers`, 'now carries much more code than the earlier version');
  }

  const findings = sortFindings(acc.findings);
  // Never lighter than the new version's own verdict: an update that blocks
  // blocks, whatever the earlier version was.
  let verdict: Verdict = after.verdict;
  for (const f of findings) verdict = worst(verdict, f.action);
  for (const f of added) verdict = worst(verdict, f.action);
  return { reviewVersion: REVIEW_VERSION, verdict, findings, added, previous: { verdict: before.verdict }, next: after };
}
