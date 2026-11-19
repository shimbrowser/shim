// What a shim declares about the hosts its handlers fetch from (D20): entries of
// `spec.permissions` written `fetch:<host>`. A host that gates `api.fetch` lets an
// untrusted shim reach only declared hosts it was also granted; one that doesn't
// gate treats the entries as documentation. One grammar and one matching rule for
// every host and for lint, so a declaration means the same thing everywhere.
//
// The grammar is `fetch:` plus a lowercase hostname (`api.example.com`), or a
// subdomain wildcard (`*.example.com`) with the meaning `match.hosts` gives it:
// any subdomain, never the bare apex. No scheme, port, path or userinfo, and no
// bare `*`: a declaration names who may be reached, never "anyone". A target's own
// port doesn't matter, as with a `match.hosts` entry that carries none.
//
// Pure and dependency-free (fetch-declaration-harness).
import { hostPatternProblem } from './match-scope';

export const FETCH_PERMISSION_PREFIX = 'fetch:';

/** Whether a permission name is in the `fetch:` family (well-formed or not). */
export function isFetchPermission(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(FETCH_PERMISSION_PREFIX);
}

/** The host pattern after `fetch:`, unchecked. */
export function fetchPatternOf(name: string): string {
  return name.slice(FETCH_PERMISSION_PREFIX.length);
}

/**
 * Why `name` isn't a valid `fetch:` declaration, as a message a model can act
 * on, or null when it is one. A name outside the family is not this function's
 * business and answers null.
 */
export function fetchPermissionProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !isFetchPermission(name)) return null;
  const pattern = fetchPatternOf(name);
  const show = JSON.stringify(name);
  if (pattern === '' || pattern === '*') return `${show}: name a host, as "fetch:api.example.com" or "fetch:*.example.com" (a declaration can't be "anyone")`;
  if (pattern.includes(':')) return `${show}: a fetch declaration names a host only, with no scheme, port or path`;
  const problem = hostPatternProblem(pattern);
  if (problem) return `${show}: ${problem.replace(/^"[^"]*": /, '')}`;
  return null;
}

/** Every well-formed declared host pattern of a permissions list, in order, without repeats. */
export function declaredFetchHosts(permissions: unknown): string[] {
  if (!Array.isArray(permissions)) return [];
  const out: string[] = [];
  for (const p of permissions) {
    if (typeof p !== 'string' || !isFetchPermission(p) || fetchPermissionProblem(p) !== null) continue;
    const pattern = fetchPatternOf(p);
    if (!out.includes(pattern)) out.push(pattern);
  }
  return out;
}

/** Whether one declared pattern covers a target host (lowercase hostname, port ignored). */
export function fetchPatternCovers(pattern: string, host: string): boolean {
  if (pattern.startsWith('*.')) return host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
  return host === pattern;
}

/**
 * The declared patterns that cover `host`, the most specific first (an exact
 * host before a wildcard, a longer suffix before a shorter one).
 */
export function fetchPatternsCovering(patterns: readonly string[], host: string): string[] {
  const target = host.toLowerCase();
  return patterns
    .filter((p) => fetchPatternCovers(p, target))
    .sort((a, b) => Number(a.startsWith('*.')) - Number(b.startsWith('*.')) || b.length - a.length);
}

/**
 * The one spelling a fetch target is compared in, or null when `host` isn't
 * already in it: lowercase, punycode for an internationalized name, no trailing
 * dot, exactly what URL parsing makes of it. A host that isn't canonical is
 * refused rather than normalized, so no variant spelling (`evil.com.`, `EVIL.com`,
 * a Unicode name beside its `xn--` form) can step around a decision stored under
 * the canonical one. Every comparison of a target, a redirect hop, a declared
 * pattern or a stored decision goes through this.
 */
export function canonicalFetchHost(host: unknown): string | null {
  if (typeof host !== 'string' || host === '' || host.endsWith('.')) return null;
  try {
    return new URL(`http://${host}/`).hostname === host ? host : null;
  } catch {
    return null;
  }
}

/**
 * Whether two declared patterns can cover a common host: equal, a wildcard covering an exact host, or two
 * wildcards one of which covers the other's subdomains. A decision about one bears on a request held on the other.
 */
export function fetchPatternsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const wa = a.startsWith('*.');
  const wb = b.startsWith('*.');
  if (!wa && !wb) return false;
  if (wa && !wb) return fetchPatternCovers(a, b);
  if (wb && !wa) return fetchPatternCovers(b, a);
  // Two wildcards: *.x.test and *.y.x.test share y.x.test's subdomains; *.x.test and *.z.test share nothing.
  return a.slice(1).endsWith(b.slice(1)) || b.slice(1).endsWith(a.slice(1));
}
