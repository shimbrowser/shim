// What kind of site a host is, from a bundled hand-curated list (site-kinds-data.ts). Pure and local: a host is
// looked up, never sent anywhere. A host the list does not carry is Unknown (`null`), and Unknown never matches
// any kind, so a rule that asks "is this a news site" is false for everything the list has not named.
import { SITE_KINDS, SITE_KIND_ENTRIES, type SiteKind } from './site-kinds-data';

export { SITE_KINDS, SITE_KIND_ENTRIES };
export type { SiteKind };

const KIND_BY_HOST: ReadonlyMap<string, SiteKind> = (() => {
  const map = new Map<string, SiteKind>();
  for (const [host, kind] of SITE_KIND_ENTRIES) if (!map.has(host)) map.set(host, kind);
  return map;
})();

export function isSiteKind(value: unknown): value is SiteKind {
  return typeof value === 'string' && (SITE_KINDS as readonly string[]).includes(value);
}

// The kind of the site `host` belongs to: the host itself or the nearest listed parent (www.nytimes.com is
// nytimes.com). Never matches a bare public suffix, so `co.uk` is not a site.
export function siteKindOf(host: string): SiteKind | null {
  if (typeof host !== 'string') return null;
  const bare = host.trim().toLowerCase().replace(/\.$/, '').replace(/:\d+$/, '');
  if (bare === '' || bare.includes('/') || bare.includes(':') || bare.startsWith('[')) return null;
  const labels = bare.split('.');
  if (labels.length < 2 || labels.some((l) => l === '')) return null;
  for (let i = 0; i <= labels.length - 2; i++) {
    const kind = KIND_BY_HOST.get(labels.slice(i).join('.'));
    if (kind) return kind;
  }
  return null;
}

// Whether a shim's kind scope lets auto mode adopt `host`: no scope allows every host, a scope allows only a host of
// its kind (never an Unknown one), and a scope that does not parse allows none. The one rule the adoption gate and
// every surface that says "will set itself up here" share.
export function scopeAllowsHost(scope: unknown, host: string, kindOf: (host: string) => SiteKind | null = siteKindOf): boolean {
  if (scope === undefined) return true;
  const parsed = parseAutoScope(scope);
  return parsed !== null && kindOf(host) === parsed.kind;
}

// `spec.autoScope` as stored: exactly `{ kind }` with a known kind. Anything else is not a scope.
export function parseAutoScope(value: unknown): { kind: SiteKind } | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== 'kind') return null;
  return isSiteKind(record.kind) ? { kind: record.kind } : null;
}
