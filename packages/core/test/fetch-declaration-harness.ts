// Pins the `fetch:<host>` declaration grammar and its matching (src/fetch-declaration.ts,
// D20): what a well-formed entry is, which hosts a pattern covers, and how lint and
// the preflight treat the entries.
//
//   node out/packages/core/test/fetch-declaration-harness.js

import {
  fetchPatternsOverlap, canonicalFetchHost, declaredFetchHosts, fetchPatternCovers, fetchPatternsCovering, fetchPermissionProblem, isFetchPermission,
} from '../src/fetch-declaration';
import { lintSpec } from '../src/spec-lint';
import { apiFetchCalls } from '../src/capability-refs';
import { preflightSpec } from '../src/capability-preflight';
import type { PageHostCapabilities } from '../src/page-host';
import type { Spec } from '../src/types';

let failures = 0;
function check(label: string, cond: boolean, detail = ''): void {
  if (cond) return;
  failures++;
  console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`);
}

console.log('\n=== fetch-declaration harness ===\n');

for (const ok of ['fetch:api.example.com', 'fetch:example.com', 'fetch:*.example.com', 'fetch:a-b.example.co.uk', 'fetch:93.184.216.34']) {
  check(`${ok} is well-formed`, fetchPermissionProblem(ok) === null, String(fetchPermissionProblem(ok)));
}
for (const bad of [
  'fetch:', 'fetch:*', 'fetch:*.com.', 'fetch:https://example.com', 'fetch:example.com:8443', 'fetch:example.com/path',
  'fetch:Example.com', 'fetch:user@example.com', 'fetch:*.localhost', 'fetch:exa mple.com', 'fetch:.example.com', 'fetch:**.example.com',
]) {
  const problem = fetchPermissionProblem(bad);
  check(`${JSON.stringify(bad)} is refused`, problem !== null);
  check(`${JSON.stringify(bad)} is refused in words`, problem === null || problem.length > 20, String(problem));
}
check('a non-fetch name is not this grammar\'s business', fetchPermissionProblem('ai') === null && !isFetchPermission('ai'));
check('a non-string is not a fetch permission', !isFetchPermission(42) && fetchPermissionProblem(42) === null);

check('declaredFetchHosts keeps valid patterns in order without repeats',
  JSON.stringify(declaredFetchHosts(['ai', 'fetch:b.example.com', 'fetch:*.cdn.example.com', 'fetch:b.example.com', 'fetch:bad host'])) === JSON.stringify(['b.example.com', '*.cdn.example.com']));
check('declaredFetchHosts of a non-array is empty', declaredFetchHosts('fetch:a.com').length === 0 && declaredFetchHosts(undefined).length === 0);

check('exact covers itself', fetchPatternCovers('api.example.com', 'api.example.com'));
check('exact does not cover a subdomain', !fetchPatternCovers('example.com', 'www.example.com'));
check('wildcard covers a subdomain', fetchPatternCovers('*.example.com', 'www.example.com'));
check('wildcard covers a nested subdomain', fetchPatternCovers('*.example.com', 'a.b.example.com'));
check('wildcard never covers the apex', !fetchPatternCovers('*.example.com', 'example.com'));
check('wildcard never covers a lookalike', !fetchPatternCovers('*.example.com', 'notexample.com') && !fetchPatternCovers('*.example.com', 'example.com.evil.test'));
check('covering is ordered exact first, then the longer suffix',
  JSON.stringify(fetchPatternsCovering(['*.example.com', '*.cdn.example.com', 'a.cdn.example.com'], 'a.cdn.example.com'))
  === JSON.stringify(['a.cdn.example.com', '*.cdn.example.com', '*.example.com']));
check('covering lowercases the target', fetchPatternsCovering(['api.example.com'], 'API.Example.com').length === 1);

check('canonical hosts pass as they are', canonicalFetchHost('api.example.com') === 'api.example.com' && canonicalFetchHost('xn--bcher-kva.example') === 'xn--bcher-kva.example');
for (const bad of ['api.example.com.', 'API.example.com', 'bücher.example', '', 'a b.test', 'a/b.test']) check(`${JSON.stringify(bad)} is not canonical`, canonicalFetchHost(bad) === null);
check('a non-string is not canonical', canonicalFetchHost(undefined) === null);

check('equal patterns overlap', fetchPatternsOverlap('a.example.com', 'a.example.com'));
check('a wildcard overlaps an exact host it covers, both ways', fetchPatternsOverlap('*.example.com', 'a.example.com') && fetchPatternsOverlap('a.example.com', '*.example.com'));
check('…but not the apex or another domain', !fetchPatternsOverlap('*.example.com', 'example.com') && !fetchPatternsOverlap('*.example.com', 'a.other.test'));
check('two wildcards overlap when one covers the other\'s subdomains', fetchPatternsOverlap('*.example.com', '*.a.example.com') && fetchPatternsOverlap('*.a.example.com', '*.example.com') && !fetchPatternsOverlap('*.a.example.com', '*.b.example.com'));
check('two different exact hosts do not', !fetchPatternsOverlap('a.example.com', 'b.example.com'));

// Lint: a malformed entry is an error; an undeclared literal third-party fetch warns (authored only).
const base = (permissions: string[], src: string): Spec => ({
  id: 's', version: 1, match: { hosts: ['news.example.com'] },
  rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: 'h1' } }, mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: src } }],
  permissions,
} as unknown as Spec);
const fetchSrc = 'function h({ api }) { return api.fetch("https://api.other.test/v1/x"); }';
const bad = lintSpec(base(['fetch:*'], fetchSrc));
check('lint errors on a malformed declaration', bad.errors.some((e) => e.includes('fetch:*')), JSON.stringify(bad.errors));
const undeclared = lintSpec(base([], fetchSrc));
check('lint warns on an undeclared literal third-party host', undeclared.warnings.some((w) => w.includes('api.other.test') && w.includes('fetch:api.other.test')), JSON.stringify(undeclared.warnings));
check('…and it is only a warning', undeclared.errors.length === 0, JSON.stringify(undeclared.errors));
check('a declared host is quiet', !lintSpec(base(['fetch:api.other.test'], fetchSrc)).warnings.some((w) => w.includes('api.other.test')));
check('a wildcard declaration covers it', !lintSpec(base(['fetch:*.other.test'], fetchSrc)).warnings.some((w) => w.includes('api.other.test')));
check('the shim\'s own host and its subdomains are not third-party',
  !lintSpec(base([], 'function h({ api }) { return api.fetch("https://x.news.example.com/x"); }')).warnings.some((w) => w.includes('x.news.example.com')));
check('a sibling subdomain is not provably the same site without a classifier',
  lintSpec(base([], 'function h({ api }) { return api.fetch("https://api.example.com/x"); }')).warnings.some((w) => w.includes('api.example.com')));
const multi = (hosts: string[], src: string): Spec => ({ ...base([], src), match: { hosts } } as unknown as Spec);
check('two co.uk sites are two sites: no shared-suffix guess', lintSpec(multi(['a.co.uk'], 'function h({ api }) { return api.fetch("https://b.co.uk/x"); }')).warnings.some((w) => w.includes('b.co.uk')));
check('a subdomain of the match host is quiet', !lintSpec(multi(['example.com'], 'function h({ api }) { return api.fetch("https://api.example.com/x"); }')).warnings.some((w) => w.includes('api.example.com')));
check('a wildcard match host covers its subdomains', !lintSpec(multi(['*.example.com'], 'function h({ api }) { return api.fetch("https://a.example.com/x"); }')).warnings.some((w) => w.includes('a.example.com')));
check('a multi-site shim is warned when the target is local to only one of its sites', lintSpec(multi(['example.com', 'other.test'], 'function h({ api }) { return api.fetch("https://api.example.com/x"); }')).warnings.some((w) => w.includes('api.example.com')));
check('…and quiet when it is local to every one', !lintSpec(multi(['example.com', 'api.example.com'], 'function h({ api }) { return api.fetch("https://api.example.com/x"); }')).warnings.some((w) => w.includes('api.example.com')));
check('a browser classifier decides when it is given', !lintSpec(multi(['a.co.uk'], 'function h({ api }) { return api.fetch("https://b.co.uk/x"); }'), undefined, { sameSite: () => true }).warnings.some((w) => w.includes('b.co.uk')));
check('…and a classifier that says no warns', lintSpec(multi(['example.com'], 'function h({ api }) { return api.fetch("https://api.example.com/x"); }'), undefined, { sameSite: () => false }).warnings.some((w) => w.includes('api.example.com')));
check('a global shim (no hosts of its own, no declarations) is not told to declare', !lintSpec({ ...base([], fetchSrc), global: true } as unknown as Spec).warnings.some((w) => w.includes('doesn\'t declare')));
const both = 'function h({ api }) { api.fetch("https://api.other.test/plain"); return api.fetch("https://api.other.test/keyed", { secrets: ["token"] }); }';
check('a plain and a placed-secret call to the same host in one handler: only the plain one warns', lintSpec(base([], both)).warnings.filter((w) => w.includes('api.other.test')).length === 1, JSON.stringify(lintSpec(base([], both)).warnings));
check('a placed-secret call alone is not told to declare a fetch host', !lintSpec(base([], 'function h({ api }) { return api.fetch("https://api.other.test/keyed", { method: "POST", headers: { a: "(" }, secrets: ["token"] }); }')).warnings.some((w) => w.includes('api.other.test')));
check('a call after one that names secrets is still judged on its own', lintSpec(base([], 'function h({ api }) { api.fetch("https://a.other.test/k", { secrets: ["t"] }); return api.fetch("https://b.other.test/p"); }')).warnings.some((w) => w.includes('b.other.test')));
check('an imported shim is not linted for it', !lintSpec(base([], fetchSrc), undefined, { imported: true }).warnings.some((w) => w.includes('api.other.test')));
check('a computed URL is not flagged', !lintSpec(base([], 'function h({ api }) { return api.fetch(u); }')).warnings.some((w) => w.includes('doesn\'t declare')));

// Preflight: reach declarations alone don't make a host without grants refuse the spec.
const noGrants: PageHostCapabilities = {
  mutationKinds: ['hide'], iframeRules: false, apiMembers: [], secretSettings: 'none', pathScope: false, specCss: false, componentIdentity: false, engineInspection: false, trustedInput: false,
} as PageHostCapabilities;
check('fetch declarations alone pass a host without the grant subsystem', (() => {
  const r = preflightSpec(base(['fetch:api.other.test'], fetchSrc), noGrants);
  return r.ok || !r.unsupported.some((u) => u.feature === 'permissions');
})());
check('an ai permission still needs the grant subsystem', (() => {
  const r = preflightSpec(base(['ai', 'fetch:api.other.test'], fetchSrc), noGrants);
  return !r.ok && r.unsupported.some((u) => u.feature === 'permissions');
})());


// `secrets` counts only as a top-level key of the options object literal (the second argument).
const names = (src: string): boolean | undefined => apiFetchCalls(`api.fetch("https://x.test/a", ${src})`)[0]?.namesSecrets;
check('secrets: a top-level key counts', names('{ secrets: ["t"] }') === true);
check('secrets: shorthand counts', names('{ method: "GET", secrets }') === true);
check('secrets: a quoted key counts', names('{ "secrets": ["t"] }') === true && names("{ 'secrets' : [] }") === true);
check('secrets: in a body string is plain', names('{ body: "secrets: x" }') === false);
check('secrets: in a template is plain', names('{ body: `{ secrets: 1 }` }') === false);
check('secrets: in a nested object is plain', names('{ headers: { secrets: "x" } }') === false);
check('secrets: in a nested array is plain', names('{ body: [{ secrets: 1 }] }') === false);
check('secrets: in a comment is plain', names('{ /* secrets: 1 */ method: "GET" } // secrets: 2') === false);
check('secrets: a longer key is plain', names('{ secretsOnly: 1, mysecrets: 2 }') === false);
check('secrets: options passed as a variable are plain', names('opts') === false && names('{ ...opts }') === false);
check('secrets: a call with no options is plain', apiFetchCalls('api.fetch("https://x.test/a")')[0]?.namesSecrets === false);
check('secrets: a later key after a nested one counts', names('{ headers: { a: 1 }, secrets: ["t"] }') === true);
check('secrets: a variable-options call is warned for an undeclared host', lintSpec(base([], 'function h({ api }) { const o = { secrets: ["t"] }; return api.fetch("https://api.other.test/k", o); }')).warnings.some((w) => w.includes('api.other.test')));
check('secrets: a body that mentions it is warned for an undeclared host', lintSpec(base([], 'function h({ api }) { return api.fetch("https://api.other.test/k", { body: "secrets: 1" }); }')).warnings.some((w) => w.includes('api.other.test')));

if (failures) { console.error(`\n${failures} failure(s)`); process.exit(1); }
console.log('fetch-declaration harness passed');
