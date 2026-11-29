// Pins which tabs a coding agent may learn about (src/held-tabs.ts): only an
// http(s) tab on a site the extension holds for good, even when Chrome shows
// the extension the address of another (the popup's activeTab lends it).

import { heldTabInfo, heldTabs, tabInfoOf, type TabLike } from '../src/held-tabs';

let failures = 0;
let passes = 0;
function check(label: string, cond: boolean, detail = ''): void {
  if (cond) { passes++; return; }
  failures++;
  console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`);
}

const tab = (id: number, url: string | undefined, title = 'T'): TabLike => ({ id, windowId: 1, url, title, active: id === 1 });
const held = new Set(['https://held.example/*', 'http://localhost/*']);
const contains = async (origins: string[]): Promise<boolean> => origins.every((o) => held.has(o));
const asked: string[][] = [];
const recording = async (origins: string[]): Promise<boolean> => { asked.push(origins); return contains(origins); };

async function main(): Promise<void> {
  console.log('\n=== held tabs harness ===\n');
  // The case activeTab makes: the address is visible, the site isn't held.
  check('a visible address on a site not held is refused', (await heldTabInfo(tab(1, 'https://lent.example/page'), contains)) === null);
  check('a tab on a held site is answered', (await heldTabInfo(tab(2, 'https://held.example/a?b'), contains))?.url === 'https://held.example/a?b');
  check('the check asks for the host for every path, scheme kept', await (async () => {
    asked.length = 0;
    await heldTabInfo(tab(3, 'http://localhost:5173/x'), recording);
    return JSON.stringify(asked) === JSON.stringify([['http://localhost/*']]);
  })());
  check('a failing check refuses', (await heldTabInfo(tab(4, 'https://held.example/'), async () => { throw new Error('gone'); })) === null);
  check('a tab without an address is refused', (await heldTabInfo(tab(5, undefined), contains)) === null);
  check('a chrome:// tab is refused', tabInfoOf(tab(6, 'chrome://extensions/')) === null);
  check('a tab without an id is refused', tabInfoOf({ windowId: 1, url: 'https://held.example/', active: false }) === null);
  const listed = await heldTabs([tab(1, 'https://lent.example/'), tab(2, 'https://held.example/'), tab(3, 'http://localhost:3000/'), tab(4, undefined)], contains);
  check('the list keeps only held sites, in order', JSON.stringify(listed.map((t) => t.tabId)) === '[2,3]', JSON.stringify(listed));
  console.log('');
  if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
  console.log(`all held tabs checks passed (${passes})`);
}

void main();
