// Who sent a message to the worker, from the sender Chrome attaches, never
// from the message body. Two kinds of sender exist: the extension's own
// pages (the popup, the settings page), which may change what is installed,
// and the page runtime on a site, which may only ask about and store for
// the shims that run on that very site. A message is answered only on the
// kind of sender its type expects. Pure, so a harness pins it.
//
// Adding a shim happens on the settings page (settings.html#add), which is
// also a vault page: the file it reads is checked in the sandboxed
// prepare.html, and its contents are only ever shown as text.

export type SenderContext =
  /** One of the extension's own pages; `path` is its file (popup.html, settings.html, …). */
  | { kind: 'page'; path: string }
  /** The page runtime, on a site the content script was registered for; `documentId` is the sending document's, as Chrome names it. */
  | { kind: 'content'; hostname: string; port: string; origin: string; pathname: string; search: string; hash: string; tabId?: number; documentId?: string }
  | { kind: 'unknown' };

export interface SenderLike {
  id?: string;
  url?: string;
  tab?: unknown;
  documentId?: string;
}

/**
 * `extensionId` is this extension's; `extensionBase` is `chrome.runtime.getURL('')`,
 * the `chrome-extension://<id>/` prefix every page of ours has.
 */
export function senderContext(sender: SenderLike | undefined, extensionId: string, extensionBase: string): SenderContext {
  if (!sender || sender.id !== extensionId || typeof sender.url !== 'string') return { kind: 'unknown' };
  if (sender.url.startsWith(extensionBase)) {
    let path = '';
    try { path = new URL(sender.url).pathname.replace(/^\/+/, ''); } catch { /* no path */ }
    return { kind: 'page', path };
  }
  let url: URL;
  try {
    url = new URL(sender.url);
  } catch {
    return { kind: 'unknown' };
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !sender.tab) return { kind: 'unknown' };
  const tab = sender.tab as { id?: unknown };
  return {
    kind: 'content', hostname: url.hostname, port: url.port, origin: url.origin, pathname: url.pathname, search: url.search, hash: url.hash,
    ...(typeof tab.id === 'number' ? { tabId: tab.id } : {}),
    ...(typeof sender.documentId === 'string' ? { documentId: sender.documentId } : {}),
  };
}

/** Message types the extension's own pages may send. */
export const PAGE_MESSAGES: ReadonlySet<string> = new Set([
  'mode', 'shims.list', 'shims.setEnabled', 'shims.reorder', 'shims.uninstall', 'shims.remove', 'shims.undoRemove', 'shims.export', 'shims.versions', 'shims.restore', 'install.commit',
  'bridge.status', 'bridge.setEnabled', 'bridge.forget', 'sessions.list', 'sessions.stop', 'attach.pending', 'attach.answer', 'settings.fields', 'settings.set', 'settings.clear',
]);
/**
 * Messages that touch the vault, its secrets or the grants: answered only to
 * the extension's own settings page and popup, never to
 * a site, a session, the bridge, the attach card or the sandbox. Adding a
 * shim happens on the settings page too, where install.commit may approve the
 * placed secrets of the shim it installs, which its review listed, each only
 * with its site access granted in the same click.
 */
export const VAULT_MESSAGES: ReadonlySet<string> = new Set([
  'vault.status', 'vault.setup', 'vault.unlock', 'vault.lock', 'vault.reset', 'vault.changePassphrase', 'vault.rotateKey', 'vault.setLockAfter',
  'secrets.set', 'secrets.clear', 'grants.list', 'grants.approve', 'grants.revoke',
]);
/** The only pages vault messages are answered to. */
export const VAULT_PAGES: ReadonlySet<string> = new Set(['popup.html', 'settings.html']);

/** Message types the page runtime may send. */
export const CONTENT_MESSAGES: ReadonlySet<string> = new Set(['bundle', 'storage', 'settings', 'fetch', 'event']);

export function allowedFrom(type: string, context: SenderContext): boolean {
  if (context.kind === 'page') return PAGE_MESSAGES.has(type) || (VAULT_MESSAGES.has(type) && VAULT_PAGES.has(context.path));
  if (context.kind === 'content') return CONTENT_MESSAGES.has(type);
  return false;
}
