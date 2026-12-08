// Pins site-kinds: a listed host and its subdomains have their kind, everything else is Unknown, and a scope is
// exactly `{ kind }` with a known kind.
//
//   node out/packages/core/test/site-kinds-harness.js

import { SITE_KINDS, SITE_KIND_ENTRIES, isSiteKind, parseAutoScope, siteKindOf } from '../src/site-kinds';

let failures = 0;
function check(label: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`  ✓ ${label}`);
  else {
    failures++;
    console.error(`  ✗ ${label}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  }
}

console.log('lookup');
check('news site', siteKindOf('nytimes.com') === 'news');
check('subdomain takes the parent kind', siteKindOf('www.nytimes.com') === 'news' && siteKindOf('a.b.nytimes.com') === 'news');
check('two-part suffix site', siteKindOf('www.bbc.co.uk') === 'news');
check('shopping site', siteKindOf('www.amazon.com') === 'shopping');
check('docs site by subdomain entry', siteKindOf('docs.python.org') === 'docs' && siteKindOf('developer.mozilla.org') === 'docs');
check('a sibling of a subdomain entry is not docs', siteKindOf('www.python.org') === null);
check('case, port and trailing dot are ignored', siteKindOf('WWW.NYTimes.com:443') === 'news' && siteKindOf('nytimes.com.') === 'news');
check('unlisted host is Unknown', siteKindOf('example.com') === null && siteKindOf('soundeo.com') === null);
check('bare suffix and single label are Unknown', siteKindOf('co.uk') === null && siteKindOf('com') === null && siteKindOf('localhost') === null);
check('ip, ipv6 and junk are Unknown', siteKindOf('127.0.0.1') === null && siteKindOf('[::1]') === null && siteKindOf('') === null && siteKindOf('a..com') === null);
check('a lookalike suffix does not match', siteKindOf('nytimes.com.evil.example') === null && siteKindOf('notnytimes.com') === null);
check('a URL is not a host', siteKindOf('https://nytimes.com/x') === null);
check('non-string is Unknown', siteKindOf(undefined as unknown as string) === null);

console.log('data');
const seen = new Map<string, string>();
const clashes: string[] = [];
for (const [host, kind] of SITE_KIND_ENTRIES) {
  const prior = seen.get(host);
  if (prior !== undefined) clashes.push(`${host} (${prior}, ${kind})`);
  seen.set(host, kind);
}
check('no host is listed twice', clashes.length === 0, clashes.join(', '));
check('every entry is a lowercase bare host', SITE_KIND_ENTRIES.every(([h]) => h === h.toLowerCase() && !/[/:\s]/.test(h) && h.includes('.')));
check('every kind has entries', SITE_KINDS.every((k) => SITE_KIND_ENTRIES.some(([, kind]) => kind === k)));
check('launch kinds', SITE_KINDS.join(',') === 'news,shopping,docs');

console.log('scope');
check('a scope is { kind }', parseAutoScope({ kind: 'news' })?.kind === 'news');
check('unknown kind is no scope', parseAutoScope({ kind: 'music' }) === null);
check('extra keys are no scope', parseAutoScope({ kind: 'news', all: true }) === null);
check('non-objects are no scope', parseAutoScope(null) === null && parseAutoScope('news') === null && parseAutoScope(['news']) === null && parseAutoScope(true) === null);
check('isSiteKind', isSiteKind('docs') && !isSiteKind('Docs') && !isSiteKind(1));

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nall checks passed');
