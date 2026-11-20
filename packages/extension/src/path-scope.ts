// Which pages of its hosts a shim runs on (`match.paths`, core D18), decided
// once per document from the URL it loaded at: in-page navigation never
// changes which shims run there.
//
// The worker judges a document by the URL its runtime's messages come from.
// Chrome gives a content script or user script the URL its document loaded
// at as `sender.url`, and keeps it through pushState and replaceState, so
// every message of one document is judged the same (pinned in Chromium by
// extension-smoke-harness). Pure, so a harness pins the decision.

import { compilePathScope, inPathScope, type PathScope, type UrlParts } from '@shimbrowser/core/path-match';

// Compiled lists by their JSON: every message from a page asks.
const CACHE_LIMIT = 64;
const compiled = new Map<string, PathScope>();

function scopeOf(paths: unknown): PathScope {
  const key = JSON.stringify(paths);
  const hit = compiled.get(key);
  if (hit) return hit;
  const scope = compilePathScope(paths);
  compiled.set(key, scope);
  if (compiled.size > CACHE_LIMIT) {
    const oldest = compiled.keys().next();
    if (!oldest.done) compiled.delete(oldest.value);
  }
  return scope;
}

/** A page URL's parts that `match.paths` is judged on, or null for one that is absent or doesn't parse. */
export function urlPartsOf(url: string | undefined): UrlParts | null {
  if (url === undefined) return null;
  try {
    const u = new URL(url);
    return { pathname: u.pathname, search: u.search, hash: u.hash };
  } catch {
    return null;
  }
}

/** Whether a spec is limited to some pages: it declares a non-empty `match.paths`, or one that isn't a list. */
export function hasPaths(spec: { match?: unknown }): boolean {
  const match = spec.match;
  if (typeof match !== 'object' || match === null || !('paths' in match)) return false;
  const paths: unknown = (match as { paths?: unknown }).paths;
  return paths !== undefined && !(Array.isArray(paths) && paths.length === 0);
}

/**
 * Whether a spec's `match.paths` covers a page at `url`. No paths (absent or
 * `[]`) covers every page; a list that doesn't compile, or no URL to judge,
 * covers none.
 */
export function pathsCover(spec: { match?: unknown }, url: UrlParts | null): boolean {
  if (!hasPaths(spec)) return true;
  if (!url) return false;
  return inPathScope(scopeOf((spec.match as { paths?: unknown }).paths), url);
}

/** What a runtime's answer to a commit's sync says about a page-limited shim's new version. */
export type SyncVerdict = 'covered' | 'outside' | 'pending';

/**
 * Judge one runtime's sync acknowledgment for a commit of `version` of
 * `shimId`, by the live port that answered: its document's URL (Chrome's
 * sender.url for that port). Whichever document the tab shows answers for
 * itself, so a navigation during the handoff is judged by the new document.
 * An ack that didn't apply is `pending`. A document the shim's paths leave
 * out is `outside`: it rightly runs no version of the shim. Any other is
 * `covered` once it runs the version, and a port whose URL is unknown is
 * held to the version.
 */
export function syncVerdict(
  spec: { match?: unknown },
  shimId: string,
  version: number,
  ack: { applied: boolean; versions?: Record<string, number> },
  port: { url?: UrlParts } | undefined,
): SyncVerdict {
  if (!ack.applied) return 'pending';
  if (port?.url && !pathsCover(spec, port.url)) return 'outside';
  return (ack.versions?.[shimId] ?? 0) >= version ? 'covered' : 'pending';
}
