// Pins the worker's `match.paths` decision (src/path-scope.ts, core D18): no
// paths covers every page, a list covers what it names, and anything it can't
// judge (a list that doesn't compile, no URL) runs the shim nowhere. That the
// URL judged is the one each document loaded at is Chrome's, and
// extension-smoke-harness pins it in Chromium.

import { hasPaths, pathsCover, syncVerdict } from '../src/path-scope';

let failures = 0;
let passes = 0;
function check(label: string, cond: boolean, detail = ''): void {
  if (cond) { passes++; return; }
  failures++;
  console.error(`  ✗ ${label}${detail ? ' — ' + detail : ''}`);
}

const at = (pathname: string, search = '', hash = '') => ({ pathname, search, hash });
const spec = (paths?: unknown) => ({ match: paths === undefined ? { hosts: ['example.com'] } : { hosts: ['example.com'], paths } });

console.log('no paths:');
check('absent is not page-limited', !hasPaths(spec()));
check('an empty list is not page-limited', !hasPaths(spec([])));
check('absent covers every page', pathsCover(spec(), at('/a')));
check('an empty list covers every page', pathsCover(spec([]), at('/a')));
check('and even a page with no URL to judge', pathsCover(spec(), null));
check('a spec with no match at all covers every page', pathsCover({}, at('/a')));

console.log('a list:');
check('a list is page-limited', hasPaths(spec(['/history/**'])));
check('an included page is in', pathsCover(spec(['/history/**']), at('/history/2024')));
check('another page is out', !pathsCover(spec(['/history/**']), at('/settings')));
check('an exclusion leaves the rest in', pathsCover(spec(['!/']), at('/track/1')));
check('an excluded page is out', !pathsCover(spec(['!/']), at('/')));
check('a regex judges the query too', pathsCover(spec(['re:^/search\\?q=']), at('/search', '?q=x')) && !pathsCover(spec(['re:^/search\\?q=']), at('/search')));

console.log('what it cannot judge runs nowhere:');
check('no URL', !pathsCover(spec(['/history/**']), null));
check('a value that is not a list is page-limited', hasPaths(spec('oops')));
check('and covers nothing', !pathsCover(spec('oops'), at('/')));
check('a list with an entry that does not compile covers nothing', !pathsCover(spec(['/ok', 42]), at('/ok')));

console.log('a commit\'s sync, judged by the port that answered:');
{
  const scoped = spec(['/paths/in/**']);
  const v2 = { applied: true, versions: { s: 2 } };
  const none = { applied: true, versions: {} };
  const inPort = { url: at('/paths/in/a') };
  const outPort = { url: at('/paths/out') };
  check('a covered document running the version is covered', syncVerdict(scoped, 's', 2, v2, inPort) === 'covered');
  check('a covered document not running it yet is pending', syncVerdict(scoped, 's', 2, none, inPort) === 'pending');
  check('a document the paths leave out is outside, though it runs no version', syncVerdict(scoped, 's', 2, none, outPort) === 'outside');
  // The tab moved to another document during the handoff, or its runtime
  // reconnected: the port that answers is judged by its own document's URL.
  check('a replacement covered document running the version is covered', syncVerdict(scoped, 's', 2, v2, { url: at('/paths/in/b') }) === 'covered');
  check('a replacement excluded document is outside', syncVerdict(scoped, 's', 2, none, { url: at('/paths/out') }) === 'outside');
  check('an ack that did not apply is pending', syncVerdict(scoped, 's', 2, { applied: false }, outPort) === 'pending');
  check('a port whose URL is unknown is held to the version', syncVerdict(scoped, 's', 2, none, {}) === 'pending' && syncVerdict(scoped, 's', 2, v2, undefined) === 'covered');
  check('a shim with no paths is held to the version everywhere', syncVerdict(spec(), 's', 2, none, outPort) === 'pending' && syncVerdict(spec(), 's', 2, v2, outPort) === 'covered');
}

console.log('');
if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
console.log(`all path scope checks passed (${passes})`);
