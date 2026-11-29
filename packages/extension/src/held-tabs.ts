// Which tabs a coding agent may learn about: a tab on an http(s) site the
// extension holds for good. Opening the popup lends the extension the tab's
// address for a while (activeTab); that never reaches an agent, since
// `contains` (chrome.permissions.contains) answers for lasting grants only.
// Pure over the injected check, so a harness pins it.

import type { TabInfo } from './control';

export interface TabLike {
  id?: number;
  windowId: number;
  url?: string;
  title?: string;
  active: boolean;
}

/** A tab's facts, for an http(s) page whose address Chrome showed us; else null. */
export function tabInfoOf(tab: TabLike): TabInfo | null {
  if (tab.id === undefined || typeof tab.url !== 'string') return null;
  let u: URL;
  try { u = new URL(tab.url); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return { tabId: tab.id, windowId: tab.windowId, url: tab.url, title: tab.title ?? '', active: tab.active };
}

/** The tab's facts when its site is held for good; null otherwise, or when the check fails. */
export async function heldTabInfo(tab: TabLike, contains: (origins: string[]) => Promise<boolean>): Promise<TabInfo | null> {
  const info = tabInfoOf(tab);
  if (!info) return null;
  const u = new URL(info.url);
  try {
    return (await contains([`${u.protocol}//${u.hostname}/*`])) ? info : null;
  } catch {
    return null;
  }
}

/** The tabs an agent may list, in order. */
export async function heldTabs(tabs: readonly TabLike[], contains: (origins: string[]) => Promise<boolean>): Promise<TabInfo[]> {
  const out: TabInfo[] = [];
  for (const tab of tabs) {
    const info = await heldTabInfo(tab, contains);
    if (info) out.push(info);
  }
  return out;
}
