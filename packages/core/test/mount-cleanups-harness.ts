// mount-cleanups-harness — pins a mount's teardown list (packages/core/src/
// mount-cleanups.ts): registrations run once, in order, when the mount ends,
// and one that arrives after that runs at once instead of joining a list
// nothing will run again. Bare node, no DOM. The two places a mount is made
// (apply-rule.ts, route-rule.ts) are pinned to the helper by their source.
//
//   node out/packages/core/test/mount-cleanups-harness.js

import * as fs from 'fs';
import * as path from 'path';
import { addCleanup, runCleanups, setUpMount } from '../src/mount-cleanups';

let failures = 0;
function check(label: string, cond: boolean, detail?: unknown): void {
  if (cond) { console.log(`  ✓ ${label}`); return; }
  failures += 1;
  console.error(`  ✗ ${label}${detail !== undefined ? `  — ${JSON.stringify(detail)}` : ''}`);
}

console.log('a mount\'s cleanups run once, in order, when it ends');
{
  const list: Array<() => void> = [];
  const ran: string[] = [];
  const errors: unknown[] = [];
  const onError = (err: unknown): void => { errors.push(err); };
  addCleanup(list, () => { ran.push('a'); }, onError);
  addCleanup(list, () => { throw new Error('boom'); }, onError);
  addCleanup(list, () => { ran.push('b'); }, onError);
  addCleanup(list, 'not a function', onError);
  check('nothing runs while the mount is live', ran.length === 0 && list.length === 3, list.length);
  runCleanups(list, onError);
  check('they run in registration order, past a throw', JSON.stringify(ran) === JSON.stringify(['a', 'b']), ran);
  check('the throw is handed to onError', errors.length === 1);
  runCleanups(list, onError);
  check('ending the mount again runs nothing twice', JSON.stringify(ran) === JSON.stringify(['a', 'b']), ran);
}

console.log('a registration after the mount ended runs at once');
{
  const list: Array<() => void> = [];
  const errors: unknown[] = [];
  const onError = (err: unknown): void => { errors.push(err); };
  runCleanups(list, onError);
  let late = 0;
  addCleanup(list, () => { late += 1; }, onError);
  check('a late registration runs immediately', late === 1);
  check('and is not kept on the list', list.length === 0);
  addCleanup(list, () => { throw new Error('late boom'); }, onError);
  check('a late registration that throws is caught and reported', errors.length === 1);
  runCleanups(list, onError);
  check('it never runs a second time', late === 1);
}

console.log('a cleanup that registers another while the list runs');
{
  const list: Array<() => void> = [];
  const ran: string[] = [];
  const onError = (): void => { /* none expected */ };
  addCleanup(list, () => {
    ran.push('outer');
    addCleanup(list, () => { ran.push('inner'); }, onError);
  }, onError);
  runCleanups(list, onError);
  check('the nested registration runs too', JSON.stringify(ran) === JSON.stringify(['outer', 'inner']), ran);
}

console.log('a setup that throws runs what it registered, and a later mount works');
{
  const ran: string[] = [];
  const onError = (): void => undefined;
  const failedList: Array<() => void> = [];
  const failed = setUpMount(failedList, () => {
    addCleanup(failedList, () => { ran.push('failed-sub'); }, onError);
    throw new Error('setup broke');
  }, onError);
  check('the failed setup answers its error', !failed.ok && failed.error instanceof Error, failed);
  check('and its registration ran once, at once', JSON.stringify(ran) === JSON.stringify(['failed-sub']), ran);
  addCleanup(failedList, () => { ran.push('late'); }, onError);
  check('a registration after it runs at once too', JSON.stringify(ran) === JSON.stringify(['failed-sub', 'late']), ran);

  ran.length = 0;
  const list: Array<() => void> = [];
  const ok = setUpMount(list, () => {
    addCleanup(list, () => { ran.push('sub'); }, onError);
    return 'output';
  }, onError);
  check('a later setup that succeeds answers its value', ok.ok && ok.value === 'output', ok);
  check('nothing runs while that mount is live', ran.length === 0, ran);
  runCleanups(list, onError);
  runCleanups(list, onError);
  check('its cleanup runs once when it ends', JSON.stringify(ran) === JSON.stringify(['sub']), ran);
}

console.log('both mount sites use it');
{
  const src = (name: string): string => fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'packages', 'core', 'src', name), 'utf8');
  for (const name of ['apply-rule.ts', 'route-rule.ts']) {
    const text = src(name);
    check(`${name}: a handler's cleanup registers through addCleanup`, /cleanup\(fn: \(\) => void\)[^\n]*\n?[^\n]*addCleanup\(cleanups, fn,/.test(text));
    check(`${name}: a mount's teardown runs through runCleanups`, /runCleanups\(entry\.cleanups,/.test(text));
    check(`${name}: no teardown iterates the list itself`, !/for \(const fn of entry\.cleanups\)/.test(text));
  }
  // apply-rule's handler throws are caught in dispatchMutation, which resolves
  // [] and lets the mount (and its cleanups) land; a route handler's throw
  // ends the mount, so its setup runs through setUpMount.
  check('route-rule.ts: the route handler runs through setUpMount', /setUpMount\(cleanups, /.test(src('route-rule.ts')));
}

if (failures > 0) {
  console.error(`\n${failures} mount-cleanups check(s) failed`);
  process.exit(1);
}
console.log('\n✓ all mount-cleanups checks passed');
