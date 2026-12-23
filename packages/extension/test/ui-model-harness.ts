// Pins what the popup and the settings page say (src/ui/model.ts) and the
// settings page's addresses (src/settings/route.ts): the tab's site, each
// shim's status line and a site's headline, the groups and search of All
// shims, the words for a time and a version, where a key goes, the fix
// prompt, and every section's address, the old ones included.

import type { ShimSummary } from '../src/messages';
import {
  bridgeStateText, moveTo, lockAfterLabel,
  tabSite, shimsOn, shimStatus, siteHeadline, hostsLabel, groupBySite, searchShims, whenText, historyRows, sentToText, fixPrompt, versionReason,
} from '../src/ui/model';
import { planPaste, type PasteField } from '../src/ui/settings-paste';
import { parseRoute, routeHash, settingsPath, type Route } from '../src/settings/route';

let failures = 0;
let passes = 0;
function check(label: string, cond: boolean, detail = ''): void {
  if (cond) { passes++; return; }
  failures++;
  console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`);
}

function shim(over: Partial<ShimSummary> = {}): ShimSummary {
  return {
    id: 's1', name: 'Shim', enabled: true, hosts: ['example.com'], installedAt: 0, ruleCount: 1, needsFullMode: false, version: 1,
    review: [], settingsCount: 0, needsSetup: false, setupNeed: null, waitingForVault: false, ...over,
  };
}

console.log('\n=== ui model harness ===\n');

console.log('the tab\'s site:');
{
  const web = tabSite('https://linear.app/team/issues');
  check('a website is web with its hostname', web.kind === 'web' && web.hostname === 'linear.app' && web.port === '', JSON.stringify(web));
  const dev = tabSite('http://localhost:5173/x');
  check('a port is kept', dev.kind === 'web' && dev.hostname === 'localhost' && dev.port === '5173', JSON.stringify(dev));
  check('chrome:// is internal', tabSite('chrome://extensions/').kind === 'internal');
  const internal = tabSite('chrome://extensions/');
  check('…labelled by scheme and host', internal.kind === 'internal' && internal.label === 'chrome://extensions', JSON.stringify(internal));
  const file = tabSite('file:///Users/x/a.html');
  check('a file is internal, as "This file"', file.kind === 'internal' && file.label === 'This file');
  check('the Chrome Web Store is internal', tabSite('https://chromewebstore.google.com/detail/x').kind === 'internal');
  check('the old store path is internal', tabSite('https://chrome.google.com/webstore/detail/x').kind === 'internal');
  check('other chrome.google.com pages are web', tabSite('https://chrome.google.com/other').kind === 'web');
  check('an extension page is internal', tabSite('chrome-extension://abc/popup.html').kind === 'internal');
  check('no url is unknown', tabSite(undefined).kind === 'unknown');
  check('garbage is unknown', tabSite('not a url').kind === 'unknown');
}

console.log('the shims on a site:');
{
  const a = shim({ id: 'a', hosts: ['example.com'] });
  const b = shim({ id: 'b', hosts: ['*.example.com'] });
  const c = shim({ id: 'c', hosts: ['localhost:5173'] });
  const d = shim({ id: 'd', hosts: ['localhost'] });
  const all = [a, b, c, d];
  check('a bare host matches itself only', shimsOn(all, 'example.com').map((s) => s.id).join() === 'a');
  check('a wildcard matches subdomains, not the apex', shimsOn(all, 'www.example.com').map((s) => s.id).join() === 'b');
  check('a port pattern needs that port', shimsOn(all, 'localhost', '5173').map((s) => s.id).join() === 'c,d' && shimsOn(all, 'localhost', '3000').map((s) => s.id).join() === 'd');
  check('a pattern without a port covers the default port', shimsOn(all, 'localhost').map((s) => s.id).join() === 'd');
  check('nothing matches elsewhere', shimsOn(all, 'other.com').length === 0);
}

console.log('a shim\'s status, most pressing first:');
{
  const st = (o: Partial<ShimSummary>) => shimStatus(shim(o));
  check('running says nothing', st({}).text === null && st({}).bucket === 'running');
  check('off', st({ enabled: false }).bucket === 'off' && st({ enabled: false }).text === 'Off');
  check('needs user scripts beats off', st({ needsFullMode: true, enabled: false }).text === 'Can’t run: needs user scripts');
  check('off beats needing setup', st({ enabled: false, needsSetup: true, setupNeed: 'key' }).bucket === 'off');
  check('overlapping private-world shims are blocked', st({ vault: { overlapping: ['X'] } }).tone === 'blocked'
    && st({ vault: { overlapping: ['X'] } }).text === 'Not running: too many shims that run code here');
  check('a missing key', st({ needsSetup: true, setupNeed: 'key' }).text === 'Needs your API key');
  check('a missing setting', st({ needsSetup: true, setupNeed: 'settings' }).text === 'Needs setup');
  check('setup beats the vault', st({ needsSetup: true, setupNeed: 'key', waitingForVault: true }).bucket === 'setup');
  check('waiting for the vault', st({ waitingForVault: true }).text === 'Waiting for the vault');
  check('the vault beats review', st({ waitingForVault: true, review: [{ ruleId: 'r', reason: 'x', occurredAt: 1 }] }).bucket === 'vault');
  check('one rule needs review', st({ review: [{ ruleId: 'r', reason: 'x', occurredAt: 1 }] }).text === '1 rule needs review');
  check('two rules need review', st({ review: [{ ruleId: 'r', reason: 'x', occurredAt: 1 }, { ruleId: 's', reason: 'y', occurredAt: 2 }] }).text === '2 rules need review');
}

console.log('a site\'s headline:');
{
  check('nothing', siteHeadline([]) === 'Nothing running');
  check('only off shims run nothing', siteHeadline([shim({ enabled: false })]) === 'Nothing running');
  check('one running and one needing setup', siteHeadline([shim(), shim({ needsSetup: true, setupNeed: 'key' })]) === '1 running · 1 needs setup');
  check('plurals', siteHeadline([shim(), shim(), shim({ needsSetup: true }), shim({ needsSetup: true })]) === '2 running · 2 need setup');
  check('a shim in review still runs', siteHeadline([shim({ review: [{ ruleId: 'r', reason: 'x', occurredAt: 1 }] })]) === '1 running · 1 needs review');
  check('waiting for the vault', siteHeadline([shim({ waitingForVault: true })]) === '1 waiting for the vault');
}

console.log('sites as words and groups:');
{
  check('no host', hostsLabel([]) === 'No site');
  check('one', hostsLabel(['a.com']) === 'a.com');
  check('two', hostsLabel(['a.com', 'b.com']) === 'a.com and b.com');
  check('four', hostsLabel(['a.com', 'b.com', 'c.com', 'd.com']) === 'a.com, b.com and 2 more');
  const groups = groupBySite([
    shim({ id: '1', hosts: ['linear.app'] }),
    shim({ id: '2', hosts: ['youtube.com'] }),
    shim({ id: '3', hosts: ['linear.app'] }),
    shim({ id: '4', hosts: ['b.com', 'a.com'] }),
    shim({ id: '5', hosts: ['a.com', 'b.com'] }),
  ]);
  check('one group per set of sites, in first-seen order', groups.map((g) => g.label).join('|') === 'linear.app|youtube.com|b.com and a.com', groups.map((g) => g.label).join('|'));
  check('a group keeps its shims in order', groups[0]?.shims.map((s) => s.id).join() === '1,3');
  check('the same sites in another order are one group', groups[2]?.shims.map((s) => s.id).join() === '4,5');
  check('the icon comes from the first host', groups[2]?.iconHost === 'b.com');
}

console.log('search:');
{
  const list = [shim({ id: '1', name: 'Dislike counts', hosts: ['www.youtube.com'] }), shim({ id: '2', name: 'Due badges', hosts: ['linear.app'], description: 'Colored due dates' })];
  check('an empty search finds all', searchShims(list, '  ').length === 2);
  check('by name, ignoring case', searchShims(list, 'DISLIKE').map((s) => s.id).join() === '1');
  check('by site', searchShims(list, 'linear').map((s) => s.id).join() === '2');
  check('by description', searchShims(list, 'colored').map((s) => s.id).join() === '2');
  check('every word must hold', searchShims(list, 'due youtube').length === 0 && searchShims(list, 'due linear').length === 1);
}

console.log('times and versions:');
{
  const now = new Date(2026, 10, 28, 15, 0).getTime();
  check('today', whenText(new Date(2026, 10, 28, 13, 10).getTime(), now) === 'today, 1:10 PM', whenText(new Date(2026, 10, 28, 13, 10).getTime(), now));
  check('yesterday', whenText(new Date(2026, 10, 27, 9, 2).getTime(), now) === 'yesterday, 9:02 AM');
  check('this year', whenText(new Date(2026, 10, 23, 9, 0).getTime(), now) === 'Nov 23');
  check('another year', whenText(new Date(2025, 10, 23, 9, 0).getTime(), now) === 'Nov 23, 2025');
  check('reasons', versionReason('install') === 'Installed' && versionReason('rebase') === 'Re-found after a site change' && versionReason('restore').startsWith('Restored') && versionReason('commit').startsWith('Edited') && versionReason('?') === 'Changed');
  const rows = historyRows([{ version: 1, at: new Date(2026, 10, 18).getTime(), reason: 'install' }, { version: 3, at: now, reason: 'commit' }, { version: 2, at: new Date(2026, 10, 23).getTime(), reason: 'rebase' }], 3, now);
  check('newest first', rows.map((r) => r.version).join() === '3,2,1');
  check('the current one marked, only it', rows[0]?.current === true && rows.slice(1).every((r) => !r.current));
  check('a row reads its version, reason and time', rows[1]?.title === 'Version 2' && rows[1]?.detail === 'Re-found after a site change · Nov 23', JSON.stringify(rows[1]));
}

console.log('lock-after words:');
{
  check('the until-quit choice', lockAfterLabel(0) === 'Only when Chrome quits');
  check('hours and minutes', lockAfterLabel(12 * 3600_000) === '12 hours' && lockAfterLabel(15 * 60_000) === '15 minutes');
}

console.log('reorder moves:');
{
  check('down one', moveTo(['a', 'b', 'c'], 'a', 1).join() === 'b,a,c');
  check('to the top', moveTo(['a', 'b', 'c'], 'c', 0).join() === 'c,a,b');
  check('to the end, past it clamps', moveTo(['a', 'b', 'c'], 'a', 9).join() === 'b,c,a');
  check('above the top clamps', moveTo(['a', 'b', 'c'], 'b', -1).join() === 'b,a,c');
  check('an unknown id changes nothing', moveTo(['a', 'b'], 'x', 0).join() === 'a,b');
}

console.log('the coding agents line:');
{
  const b = { enabled: true, connected: true, error: null, sessions: 0 };
  check('off says nothing: the switch says it', bridgeStateText({ ...b, enabled: false }) === null);
  check('on with no agent says nothing, not connected', bridgeStateText(b) === null);
  check('agents at work', bridgeStateText({ ...b, sessions: 1 }) === '1 agent working' && bridgeStateText({ ...b, sessions: 2 }) === '2 agents working');
  check('a failed connection', bridgeStateText({ ...b, connected: false, error: 'x' }) === 'Not connected');
  check('still connecting', bridgeStateText({ ...b, connected: false }) === 'Connecting…');
}

console.log('where a key goes:');
{
  check('a header with a format', sentToText({ origin: 'https://api.linear.app', placement: { header: 'Authorization' }, format: 'Bearer {}' }) === 'Added to requests to api.linear.app, in the Authorization header as “Bearer …”.');
  check('a header, the value alone', sentToText({ origin: 'https://api.x.com', placement: { header: 'X-Key' }, format: '{}' }) === 'Added to requests to api.x.com, in the X-Key header.');
  const q = sentToText({ origin: 'https://api.x.com:8443', placement: { query: 'key' }, format: '{}' });
  check('a query parameter', q.startsWith('Added to requests to api.x.com:8443, in the web address as key=….'), q);
  check('…says web addresses are logged', q.includes('record web addresses in their logs') && q.includes('error-report collector'));
  check('a header says nothing of logs', !sentToText({ origin: 'https://api.x.com', placement: { header: 'X-Key' }, format: '{}' }).includes('logs'));
  check('a query parameter with a format', sentToText({ origin: 'https://api.x.com', placement: { query: 'auth' }, format: 'token {}' }).includes('auth=token …'));
}

console.log('the fix prompt:');
{
  const one = fixPrompt({ name: 'Click to play', hosts: ['www.cnn.com'], review: [{ ruleId: 'pause-autoplay', reason: 'no match', occurredAt: 1 }] });
  check('names the shim, the site and the rule', one.includes('"Click to play"') && one.includes('www.cnn.com') && one.includes('- "pause-autoplay": no match'));
  check('one rule reads singular', one.includes('this rule') && one.includes('it changes'));
  const two = fixPrompt({ name: 'X', hosts: ['a.com'], review: [{ ruleId: 'a', reason: 'x', occurredAt: 1 }, { ruleId: 'b', reason: 'y', occurredAt: 2 }] });
  check('two read plural', two.includes('these rules') && two.includes('they change') && two.split('\n').filter((l) => l.startsWith('- ')).length === 2);
}

console.log('the settings page\'s addresses:');
{
  const sections: Route[] = [{ section: 'shims' }, { section: 'add' }, { section: 'vault' }, { section: 'agents' }, { section: 'scripts' }, { section: 'about' }, { section: 'shim', id: 'abc' }];
  for (const r of sections) {
    const back = parseRoute('', routeHash(r));
    check(`${r.section} round-trips`, JSON.stringify(back) === JSON.stringify(r), JSON.stringify(back));
    check(`${r.section} has a settings path`, settingsPath(r) === `settings.html${routeHash(r)}`);
  }
  const odd: Route = { section: 'shim', id: 'a/b c#d?é' };
  check('an id with odd characters round-trips', JSON.stringify(parseRoute('', routeHash(odd))) === JSON.stringify(odd), routeHash(odd));
  check('the hash is encoded', !routeHash(odd).slice(1).includes('#') && !routeHash(odd).includes(' '));
  check('no address is All shims', JSON.stringify(parseRoute('', '')) === '{"section":"shims"}');
  check('an unknown hash is All shims', JSON.stringify(parseRoute('', '#nope')) === '{"section":"shims"}');
  check('an empty shim id is All shims', JSON.stringify(parseRoute('', '#shim/')) === '{"section":"shims"}');
  check('the old ?shim= address', JSON.stringify(parseRoute('?shim=xyz', '')) === '{"section":"shim","id":"xyz"}');
  check('the old ?vault address', JSON.stringify(parseRoute('?vault', '')) === '{"section":"vault"}');
  check('a hash wins over the old query', JSON.stringify(parseRoute('?vault', '#about')) === '{"section":"about"}');
}

console.log('settings pasted from the Shim browser:');
{
  const fields: PasteField[] = [
    { key: 'name', label: 'Your name', type: 'text', isSet: false, blocked: null },
    { key: 'limit', label: 'Limit', type: 'number', isSet: true, blocked: null },
    { key: 'on', label: 'On', type: 'boolean', isSet: false, blocked: null },
    { key: 'mode', label: 'Mode', type: 'select', options: ['a', 'b'], isSet: false, blocked: null },
    { key: 'apiKey', label: 'Key', type: 'secret', isSet: true, blocked: null },
    { key: 'other', label: 'Other key', type: 'secret', isSet: false, blocked: 'Unlock the secrets vault first' },
  ];
  const text = ['# Shim settings: Track Notes', '# Hosts: soundeo.com', 'name="Joel"', 'limit=50', 'on=yes', 'mode=c', 'apiKey="sb_123"', 'other="x"',
    'SHIM_CONNECTION_SHARED_URL="https://x.supabase.co"', 'SHIM_CONNECTION_SHARED_KEY="k"', 'stray=1', 'not a line'].join('\n');
  const plan = planPaste(text, fields);
  check('it reads', plan.ok, JSON.stringify(plan));
  if (plan.ok) {
    const row = (k: string) => plan.rows.find((r) => r.key === k);
    check('text, quoted', row('name')?.value === 'Joel' && row('name')?.replacing === false);
    check('a number, replacing a value already set', row('limit')?.value === 50 && row('limit')?.replacing === true);
    check('a refused boolean and option say why', row('on')?.refused === 'Not true or false' && row('mode')?.refused === 'Not one of its choices');
    check('a secret is kept as text and marked secret', row('apiKey')?.value === 'sb_123' && row('apiKey')?.secret === true);
    check('a secret that can\'t be stored now says why', row('other')?.refused === 'Unlock the secrets vault first' && row('other')?.value === undefined);
    check('only declared keys become rows', plan.rows.length === 6, plan.rows.map((r) => r.key).join());
    check('a connection is named as not working here', plan.skipped.some((l) => l.includes('Database connections (shared)')), plan.skipped.join(' | '));
    check('an unknown key and an unreadable line are reported', plan.skipped.some((l) => l.includes('stray')) && plan.skipped.some((l) => l.includes('line 12')), plan.skipped.join(' | '));
  }
  const clash = planPaste('SHIM_CONNECTION_SHARED_KEY="secret"', [{ key: 'SHIM_CONNECTION_SHARED_KEY', label: 'Clash', type: 'text', isSet: false, blocked: null }]);
  check('a connection key never becomes a setting, even one named like it', clash.ok && clash.rows.length === 0 && clash.skipped.some((l) => l.includes('Database connections')), JSON.stringify(clash));
  check('empty text', !planPaste('  ', fields).ok);
  check('text with nothing in it', !planPaste('# only a comment', fields).ok);
}

console.log('');
if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
console.log(`all ui model checks passed (${passes})`);
