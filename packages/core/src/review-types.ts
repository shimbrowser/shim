// The shapes, finding catalog and verdict policy of the static reviewer
// (review.ts). Kept apart so a registry can read the policy table without the
// engine.

export const REVIEW_VERSION = 1;

export type Severity = 'info' | 'low' | 'medium' | 'high';
// What a finding does to the verdict: nothing, send it to a person, or refuse.
export type Action = 'pass' | 'flag' | 'block';
export type Verdict = Action;

export interface Span { start: number; end: number; line: number; column: number }

// Where a finding sits. `shim` is the spec id; `host` is set inside a global
// shim's per-site implementation; `file` inside a composition.
export interface Where {
  shim?: string;
  host?: string;
  rule?: string;
  handler?: string;
  file?: string;
  span?: Span;
}

export interface Finding {
  id: string;
  severity: Severity;
  // The verdict this finding contributes, under the policy the report was built with.
  action: Action;
  where: Where;
  // A bounded excerpt of what was found, as text.
  evidence: string;
  message: string;
}

export interface ReviewSummary {
  matchHosts: string[];
  matchPaths: string[];
  // How first-party was decided: only by the shim's own `match.hosts` patterns.
  firstPartyBasis: 'match-hosts-patterns';
  hosts: {
    // Hosts the shim's code names or reaches that share a registrable domain with its own.
    firstParty: string[];
    thirdParty: string[];
    // Hosts the shim declares it may fetch (`fetch:<host>` permissions).
    declared: string[];
  };
  // Network mechanisms found in code, as labels.
  channels: string[];
  // `api.*` surfaces the code touches.
  apiSurfaces: string[];
  permissions: string[];
  usesAi: boolean;
  mutationKinds: string[];
  code: { handlers: number; bytes: number; rules: number; inertFiles: number };
  includesData: boolean;
  includesConversation: boolean;
  // The file carries non-secret setting values from its author.
  includesSettings: boolean;
}

export interface ReviewReport {
  reviewVersion: typeof REVIEW_VERSION;
  format: string;
  name: string;
  verdict: Verdict;
  findings: Finding[];
  summary: ReviewSummary;
  // A pack or collection: one report per member, whose verdicts roll up into this one.
  members?: ReviewReport[];
  // True when a size or count limit left part of the input unread. The
  // `review-limit-exceeded` finding says which.
  limited: boolean;
  // Set when the engine itself failed on this file (never a finding, so no policy can remap it). The verdict is
  // `block` and nothing else in the report can be relied on; a caller must show that the review could not complete.
  failure?: string;
}

// Which finding ids end a review at `block` or `flag`; every other id passes.
// A registry applies its own by passing a different table.
export interface ReviewPolicy {
  policyVersion: 1;
  block: string[];
  flag: string[];
}

export const DEFAULT_POLICY: ReviewPolicy = {
  policyVersion: 1,
  block: [
    // reads something secret and sends it somewhere undeclared
    'sensitive-read-with-reach',
    // an address or name built to hide where it goes
    'obfuscated-destination',
    'obfuscated-name',
    // loads code from another site
    'remote-code-load',
    // source that reads differently from how it runs
    'bidi-control-chars',
    // a file that nests packs inside packs is not a file this review reads
    'nested-too-deep',
    // a handler source built to leave the wrapper it is compiled in
    'handler-not-self-contained',
  ],
  flag: [
    'cookie-read', 'storage-sweep', 'storage-secret-key-read', 'indexeddb-access', 'clipboard-read', 'credentials-api',
    'credential-field-literal', 'form-submit-intercept', 'network-hook',
    'sensitive-read-with-declared-reach',
    'undeclared-reach', 'api-fetch-dynamic-destination', 'navigation-with-data', 'postmessage-wildcard', 'postmessage-cross-origin',
    'webrtc-channel', 'delayed-egress-gate',
    'script-element', 'iframe-element', 'form-element', 'html-injection-active', 'meta-refresh', 'markup-duplicate-attribute', 'document-write', 'javascript-url',
    'eval', 'function-constructor', 'string-timer', 'dynamic-import', 'webassembly', 'service-worker-register',
    'dynamic-global-access', 'encoded-literal', 'escaped-string', 'packed-literal', 'minified-source', 'obfuscator-identifiers',
    'identifier-escape', 'non-ascii-identifier', 'invisible-chars', 'source-pragma', 'hidden-offscreen-code', 'unscanned-source',
    'css-exfiltration', 'css-resource-reference', 'markup-resource-reference', 'inject-invalid', 'redirect-third-party',
    'broad-match', 'runs-everywhere', 'secret-placement', 'remote-db-connection',
    'composition-mint', 'composition-write', 'composition-read-override', 'update-new-read-override',
    'not-reviewed', 'review-limit-exceeded', 'ambiguous-regex', 'listener-with-egress',
    'inline-handler-markup', 'inline-handler-attr', 'worker-created', 'rewrite-response-rule', 'intercept-rule',
    'handler-shadowed', 'unknown-mutation-kind', 'cross-site-within-match',
    'placed-secret-mismatch', 'placed-secret-unchecked', 'api-fetch-refused', 'non-canonical-host', 'fetch-declaration-invalid', 'global-fetch-declaration',
    'update-new-host', 'update-new-egress-door', 'update-new-sensitive-read', 'update-new-permission',
    'update-widened-match', 'update-newly-obfuscated', 'update-new-code', 'update-new-write', 'update-new-endpoint', 'update-new-mint', 'update-new-bundled-data',
  ],
};

export function actionFor(id: string, policy: ReviewPolicy): Action {
  if (policy.block.includes(id)) return 'block';
  if (policy.flag.includes(id)) return 'flag';
  return 'pass';
}

export function worst(a: Action, b: Action): Action {
  const rank = { pass: 0, flag: 1, block: 2 } as const;
  return rank[a] >= rank[b] ? a : b;
}

// A policy file a person or a registry supplies is data: this reads it
// defensively and returns null when it isn't a policy.
export function parsePolicy(value: unknown): ReviewPolicy | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const bag = value as { block?: unknown; flag?: unknown; policyVersion?: unknown };
  if (bag.policyVersion !== 1) return null;
  const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null);
  const block = strings(bag.block);
  const flag = strings(bag.flag);
  if (!block || !flag) return null;
  return { policyVersion: 1, block: [...block].sort(), flag: [...flag].sort() };
}

// How serious each finding is, for ordering and display. Severity describes the
// finding; the policy decides what it does to the verdict.
const HIGH = ['handler-not-self-contained', 'nested-too-deep', 'sensitive-read-with-reach', 'obfuscated-destination', 'obfuscated-name', 'remote-code-load', 'css-exfiltration', 'bidi-control-chars'];
const MEDIUM = [
  'cookie-read', 'storage-sweep', 'storage-secret-key-read', 'indexeddb-access', 'clipboard-read', 'credentials-api', 'credential-field-literal',
  'form-submit-intercept', 'network-hook', 'sensitive-read-with-declared-reach', 'undeclared-reach', 'api-fetch-dynamic-destination',
  'navigation-with-data', 'postmessage-wildcard', 'postmessage-cross-origin', 'webrtc-channel', 'delayed-egress-gate', 'script-element',
  'iframe-element', 'html-injection-active', 'meta-refresh', 'markup-duplicate-attribute', 'eval', 'function-constructor', 'string-timer', 'dynamic-import', 'webassembly',
  'dynamic-global-access', 'encoded-literal', 'escaped-string', 'packed-literal', 'minified-source', 'obfuscator-identifiers',
  'identifier-escape', 'invisible-chars', 'hidden-offscreen-code', 'unscanned-source', 'ambiguous-regex', 'listener-with-egress', 'inline-handler-markup', 'inline-handler-attr', 'worker-created', 'rewrite-response-rule', 'intercept-rule', 'handler-shadowed', 'unknown-mutation-kind', 'placed-secret-mismatch', 'placed-secret-unchecked', 'api-fetch-refused', 'non-canonical-host', 'fetch-declaration-invalid', 'global-fetch-declaration', 'css-resource-reference', 'markup-resource-reference', 'inject-invalid', 'not-reviewed',
  'review-limit-exceeded', 'update-new-host', 'update-new-egress-door', 'update-new-sensitive-read', 'update-new-permission',
  'update-widened-match', 'update-newly-obfuscated', 'update-new-code', 'update-new-write', 'update-new-mint', 'secret-placement', 'remote-db-connection', 'runs-everywhere',
  'composition-mint', 'composition-write', 'composition-read-override', 'update-new-read-override', 'redirect-third-party', 'source-pragma',
];
const LOW = [
  'placed-secret-fetch',
  'update-new-endpoint', 'update-new-bundled-data',
  'resource-address-unreadable',
  'cross-site-within-match',
  'form-element', 'document-write', 'javascript-url', 'service-worker-register', 'non-ascii-identifier', 'broad-match',
  'storage-read', 'keystroke-listener', 'clipboard-listener', 'postmessage-dynamic-target', 'egress-dynamic-destination',
  'third-party-host-literal', 'declared-reach-unused', 'main-world-handler', 'html-sink-dynamic',
];

export function severityFor(id: string): Severity {
  if (HIGH.includes(id)) return 'high';
  if (MEDIUM.includes(id)) return 'medium';
  if (LOW.includes(id)) return 'low';
  return 'info';
}
