// A mount's teardown list: what a handler registers through `api.cleanup(fn)`
// (and what a mount strategy adds) runs once, in order, when the mount ends.
//
// A registration that arrives after the list has run (asynchronous handler
// work that outlived its mount) runs at once instead of joining a list that
// will never run again, so a listener, interval or subscription started late
// is still torn down. Each fn runs in its own try/catch; a throw costs only
// that fn. Pure, no DOM.

const ended = new WeakSet<Array<() => void>>();

function runOne(fn: () => void, onError: (err: unknown) => void): void {
  try {
    fn();
  } catch (err) {
    onError(err);
  }
}

// Registers `fn` on a mount's list, or runs it now when the list already ran.
// Anything that isn't a function is ignored.
export function addCleanup(list: Array<() => void>, fn: unknown, onError: (err: unknown) => void): void {
  if (typeof fn !== 'function') return;
  const cleanup = fn as () => void;
  if (ended.has(list)) {
    runOne(cleanup, onError);
    return;
  }
  list.push(cleanup);
}

// Runs a mount's list in registration order and marks it ended: from here on
// a registration runs at once (including one made by a cleanup while the list runs).
export function runCleanups(list: Array<() => void>, onError: (err: unknown) => void): void {
  ended.add(list);
  for (const fn of list.splice(0)) runOne(fn, onError);
}

// Runs a mount's setup. A setup that throws never becomes a mount, so nothing
// else would run what it registered before throwing (a live read, a listener):
// the list runs now and is ended, and the error is handed back.
export function setUpMount<T>(
  list: Array<() => void>,
  setup: () => T,
  onError: (err: unknown) => void,
): { ok: true; value: T } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: setup() };
  } catch (error) {
    runCleanups(list, onError);
    return { ok: false, error };
  }
}
