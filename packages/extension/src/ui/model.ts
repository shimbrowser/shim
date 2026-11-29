// What the popup and the settings page say about shims: the tab's site, each
// shim's one status line, a site's headline, the groups of All shims, the
// words for a version and a time. Pure (no chrome.*, no DOM), so a harness
// pins it.

import { hostMatches } from '@shimbrowser/core/host-match';
import type { ShimSummary, VersionSummary } from '../messages';
import type { ExtensionMode } from '../capabilities';

/** Where Shim for Chrome's links go. */
export const LINKS = {
  browser: 'https://shimbrowser.com/downloads.html',
  howTo: 'https://shimbrowser.com/how-it-works.html',
  help: 'https://github.com/shimbrowser/shim/tree/main/packages/extension#readme',
  source: 'https://github.com/shimbrowser/shim',
  releases: 'https://shimbrowser.com/releases.html',
} as const;

/** The tab the popup opened on: a website, a page Chrome keeps extensions off, or nothing known. */
export type TabSite =
  | { kind: 'web'; hostname: string; port: string; url: string }
  | { kind: 'internal'; label: string }
  | { kind: 'unknown' };

/** Pages no extension may change, whatever it is allowed. */
const STORE_HOSTS = new Set(['chromewebstore.google.com', 'chrome.google.com']);

export function tabSite(url: string | undefined): TabSite {
  if (!url) return { kind: 'unknown' };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { kind: 'unknown' };
  }
  if (u.protocol === 'http:' || u.protocol === 'https:') {
    if (STORE_HOSTS.has(u.hostname) && (u.hostname !== 'chrome.google.com' || u.pathname.startsWith('/webstore'))) return { kind: 'internal', label: u.hostname };
    return { kind: 'web', hostname: u.hostname, port: u.port, url };
  }
  const label = u.protocol === 'file:' ? 'This file' : `${u.protocol}//${u.host}`;
  return { kind: 'internal', label };
}

/** The shims whose hosts cover `hostname` (and `port`), in list order. */
export function shimsOn<T extends { hosts: string[] }>(shims: readonly T[], hostname: string, port = ''): T[] {
  return shims.filter((s) => hostMatches(s.hosts, hostname, port));
}

export type StatusTone = 'running' | 'off' | 'attention' | 'blocked';

/** One shim's state, as its row's second line says it, and what its action does. */
export interface ShimStatus {
  tone: StatusTone;
  /** The line under the name; null when it just runs. */
  text: string | null;
  /** The headline bucket it counts in. */
  bucket: 'running' | 'setup' | 'review' | 'vault' | 'blocked' | 'off';
}

export function shimStatus(shim: ShimSummary): ShimStatus {
  if (shim.needsFullMode) return { tone: 'blocked', text: 'Can’t run: needs user scripts', bucket: 'blocked' };
  if (!shim.enabled) return { tone: 'off', text: 'Off', bucket: 'off' };
  if (shim.vault?.overlapping) return { tone: 'blocked', text: 'Not running: too many shims that keep secrets here', bucket: 'blocked' };
  if (shim.needsSetup) return { tone: 'attention', text: shim.setupNeed === 'key' ? 'Needs your API key' : 'Needs setup', bucket: 'setup' };
  if (shim.waitingForVault) return { tone: 'attention', text: 'Waiting for the vault', bucket: 'vault' };
  if (shim.review.length) {
    const n = shim.review.length;
    return { tone: 'attention', text: `${n} rule${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} review`, bucket: 'review' };
  }
  return { tone: 'running', text: null, bucket: 'running' };
}

/** A site's headline: "2 running · 1 needs setup", or "Nothing running". */
export function siteHeadline(shims: readonly ShimSummary[]): string {
  const counts = { running: 0, setup: 0, review: 0, vault: 0 };
  for (const shim of shims) {
    const { bucket } = shimStatus(shim);
    // A shim that needs review still runs its other rules.
    if (bucket === 'running' || bucket === 'review') counts.running += 1;
    if (bucket === 'setup' || bucket === 'review' || bucket === 'vault') counts[bucket] += 1;
  }
  const parts: string[] = [];
  if (counts.running) parts.push(`${counts.running} running`);
  if (counts.setup) parts.push(`${counts.setup} need${counts.setup === 1 ? 's' : ''} setup`);
  if (counts.review) parts.push(`${counts.review} need${counts.review === 1 ? 's' : ''} review`);
  if (counts.vault) parts.push(`${counts.vault} waiting for the vault`);
  return parts.length ? parts.join(' · ') : 'Nothing running';
}

/** The site words for a shim's hosts: "linear.app", "a.com and b.com", "a.com, b.com and 2 more". */
export function hostsLabel(hosts: readonly string[]): string {
  if (hosts.length === 0) return 'No site';
  if (hosts.length === 1) return hosts[0] ?? '';
  if (hosts.length === 2) return `${hosts[0]} and ${hosts[1]}`;
  return `${hosts[0]}, ${hosts[1]} and ${hosts.length - 2} more`;
}

export interface SiteGroup {
  key: string;
  label: string;
  /** The host the group's icon comes from. */
  iconHost: string;
  shims: ShimSummary[];
}

/** All shims, grouped by the sites they run on, groups in the order their first shim is listed. */
export function groupBySite(shims: readonly ShimSummary[]): SiteGroup[] {
  const groups = new Map<string, SiteGroup>();
  for (const shim of shims) {
    const key = [...shim.hosts].sort().join(' ');
    let group = groups.get(key);
    if (!group) {
      group = { key, label: hostsLabel(shim.hosts), iconHost: shim.hosts[0] ?? '', shims: [] };
      groups.set(key, group);
    }
    group.shims.push(shim);
  }
  return [...groups.values()];
}

/** The shims whose name, description or sites hold every word of `query`. */
export function searchShims(shims: readonly ShimSummary[], query: string): ShimSummary[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...shims];
  return shims.filter((s) => {
    const text = [s.name, s.description ?? '', ...s.hosts].join(' ').toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** A moment, as a list shows it: "today, 1:10 PM", "yesterday, 9:02 AM", "Nov 23" or "Nov 23, 2025". */
export function whenText(at: number, now: number = Date.now()): string {
  const d = new Date(at);
  const today = new Date(now);
  const startOf = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(today) - startOf(d)) / 86_400_000);
  // ICU puts a narrow no-break space before AM/PM; a plain one reads the same and copies cleanly.
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' ');
  if (days === 0) return `today, ${time}`;
  if (days === 1) return `yesterday, ${time}`;
  return d.toLocaleDateString('en-US', d.getFullYear() === today.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

/** How a version came to be. */
export function versionReason(reason: string): string {
  switch (reason) {
    case 'install': return 'Installed';
    case 'rebase': return 'Re-found after a site change';
    case 'restore': return 'Restored from an earlier version';
    case 'commit': return 'Edited with a coding agent';
    default: return 'Changed';
  }
}

/** Newest first, the current one marked. */
export function historyRows(versions: readonly VersionSummary[], current: number, now: number = Date.now()): Array<{ version: number; title: string; detail: string; current: boolean }> {
  return [...versions].sort((a, b) => b.version - a.version).map((v) => ({
    version: v.version,
    title: `Version ${v.version}`,
    detail: `${versionReason(v.reason)} · ${whenText(v.at, now)}`,
    current: v.version === current,
  }));
}

/** What to paste into Claude Code or the Shim browser to repair rules held for review. */
export function fixPrompt(shim: Pick<ShimSummary, 'name' | 'hosts' | 'review'>): string {
  const rules = shim.review.map((r) => `- "${r.ruleId}": ${r.reason}`).join('\n');
  return [
    `The shim "${shim.name}" runs on ${hostsLabel(shim.hosts)}. The site changed, and ${shim.review.length === 1 ? 'this rule' : 'these rules'} can't find what ${shim.review.length === 1 ? 'it changes' : 'they change'} any more:`,
    rules,
    'Repair the anchors on the live page, check each rule applies again, and save a new version.',
  ].join('\n');
}

/** Where a key goes and how, in Shim for Chrome's own words. */
export function sentToText(g: { origin: string; placement: { header: string } | { query: string }; format: string }): string {
  let host = g.origin;
  try { host = new URL(g.origin).host; } catch { /* the origin as declared */ }
  const shown = g.format.replace('{}', '…');
  const where = 'header' in g.placement
    ? `in the ${g.placement.header} header${g.format === '{}' ? '' : ` as “${shown}”`}`
    : `in the web address as ${g.placement.query}=${g.format === '{}' ? '…' : shown}`;
  // A key in a web address can be kept where the address is: say so, as the core description does.
  const logged = 'query' in g.placement
    ? ' Services often record web addresses in their logs, and the error-report collector the service chooses (which can be another company) may receive the address with the key in it.'
    : '';
  return `Added to requests to ${host}, ${where}.${logged}`;
}

/** The order after moving `id` to sit at `index` (top first); the same order when `id` isn't in it. */
export function moveTo(order: readonly string[], id: string, index: number): string[] {
  const from = order.indexOf(id);
  if (from < 0) return [...order];
  const rest = order.filter((x) => x !== id);
  const at = Math.max(0, Math.min(rest.length, index));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** What the Coding agents switch's line says, when the switch alone doesn't: the agents at work, or a connection that isn't there. */
export function bridgeStateText(b: { enabled: boolean; connected: boolean; error: string | null; sessions: number }): string | null {
  if (!b.enabled) return null;
  if (b.connected) return b.sessions ? `${b.sessions} agent${b.sessions === 1 ? '' : 's'} working` : null;
  return b.error !== null ? 'Not connected' : 'Connecting…';
}

/** How long the vault stays unlocked unused, as a choice reads. */
export function lockAfterLabel(ms: number): string {
  if (ms === 0) return 'Only when Chrome quits';
  const hour = 60 * 60 * 1000;
  if (ms >= hour) return `${ms / hour} hour${ms === hour ? '' : 's'}`;
  return `${ms / 60000} minutes`;
}

/** The mode's one line, for the user scripts section and the popup's menu. */
export function modeLabel(mode: ExtensionMode): string {
  return mode === 'full' ? 'On' : 'Off';
}

/** The shims that need user scripts, by name, as a sentence: "Dislike counts and Click to play videos". */
export function namesList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
