// The settings page's sections, named in its address so the popup can open
// any of them and a reload stays put: settings.html#shims, #shim/<id>, #add,
// #vault, #agents, #scripts, #about. The addresses the page had before
// (settings.html?shim=<id>, ?vault) still land on their section. Pure.

export type Route =
  | { section: 'shims' }
  | { section: 'shim'; id: string }
  | { section: 'add' }
  | { section: 'vault' }
  | { section: 'agents' }
  | { section: 'scripts' }
  | { section: 'about' };

export type SectionId = Route['section'];

const PLAIN: ReadonlySet<string> = new Set(['shims', 'add', 'vault', 'agents', 'scripts', 'about']);

/** The route an address names; All shims when it names none. */
export function parseRoute(search: string, hash: string): Route {
  const h = hash.replace(/^#/, '');
  if (h.startsWith('shim/')) {
    let id = '';
    try { id = decodeURIComponent(h.slice('shim/'.length)); } catch { /* a broken escape names no shim */ }
    if (id) return { section: 'shim', id };
  }
  if (PLAIN.has(h)) return { section: h } as Route;
  const params = new URLSearchParams(search);
  const shim = params.get('shim');
  if (shim) return { section: 'shim', id: shim };
  if (params.has('vault')) return { section: 'vault' };
  return { section: 'shims' };
}

export function routeHash(route: Route): string {
  return route.section === 'shim' ? `#shim/${encodeURIComponent(route.id)}` : `#${route.section}`;
}

/** The settings page's address for a route, for the popup to open. */
export function settingsPath(route: Route): string {
  return `settings.html${routeHash(route)}`;
}
