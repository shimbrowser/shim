// build-lock — the one lock every build of this workspace takes, so two
// builds never rewrite the same output folders at once and a build never wipes
// files under a program that is running from them.
//
// The lock is a file at the workspace root (.build.lock) holding the owner's
// pid and a token, created exclusively: of any number of contenders exactly one
// writes it. A second writer is refused with a message naming the holder. A process
// the holder started proves itself with the token (BUILD_LOCK_TOKEN_ENV), so a
// build run by the holder goes through, and the lock is released when the
// holder exits. A lock whose holder is gone (killed, not exited) is never taken
// over by a contender: replacing a file on the strength of an earlier read can't
// be made safe against another contender doing the same, so the refusal says
// whose it was and to delete the file. Nothing here depends on anything else:
// the decisions are pure functions over what the file says.
//
//   const lock = require('./build-lock.js');
//   const release = lock.acquireBuildLock({ owner: 'build', start: __dirname });

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOCK_NAME = '.build.lock';
const BUILD_LOCK_TOKEN_ENV = 'SHIM_BUILD_LOCK_TOKEN';
const BUILD_LOCK_FILE_ENV = 'SHIM_BUILD_LOCK_FILE';

/**
 * What a process does about a lock, from what the file holds: 'acquire' (none),
 * 'reenter' (the holder's own build), 'refuse' (a live holder) or 'stale' (its
 * holder is gone; refused too, with its own message).
 * @param {{ existing: { pid: number, token: string, owner: string } | null, token: string | undefined, pid: number, isAlive: (pid: number) => boolean }} input
 * @returns {'acquire' | 'reenter' | 'refuse' | 'stale'}
 */
function lockDecision({ existing, token, pid, isAlive }) {
  if (!existing) return 'acquire';
  if (token && existing.token === token) return 'reenter';
  // This process holds nothing (the in-process table said so): a lock naming its pid is an earlier process's.
  if (existing.pid === pid) return 'stale';
  return isAlive(existing.pid) ? 'refuse' : 'stale';
}

/** Parses a lock file's text; anything unreadable counts as no holder worth honouring. */
function parseLock(text) {
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && Number.isInteger(v.pid) && typeof v.token === 'string' && typeof v.owner === 'string') return v;
  } catch { /* a half-written file */ }
  return null;
}

/** The message a refused writer sees. */
function refusalMessage(existing, file) {
  const what = existing.owner === 'dev' ? '`npm run dev`' : `a ${existing.owner}`;
  return `build refused: ${what} (pid ${existing.pid}) holds ${file}. Stop it first${existing.owner === 'dev' ? ' (it rebuilds into its own staging tree while the app runs)' : ''}.`;
}

function refusal(message) {
  return Object.assign(new Error(message), { code: 'BUILD_LOCK_REFUSED' });
}

/** Ends a script whose lock was refused with the message alone; any other error returns to the caller. */
function exitIfRefused(err) {
  if (!err || err.code !== 'BUILD_LOCK_REFUSED') return;
  console.error(err.message);
  process.exit(1);
}

/** The message for a lock its holder left behind. */
function staleMessage(existing, file) {
  return `build refused: ${file} was left by ${existing.owner === 'dev' ? '`npm run dev`' : `a ${existing.owner}`} (pid ${existing.pid}), which is no longer running. A build or app it started may still be: check for one with ps, stop it, then delete that file and run again.`;
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!err && err.code === 'EPERM';
  }
}

/** The workspace root above `start` (the nearest package.json that lists workspaces), else `start`'s own package root. */
function workspaceRoot(start) {
  let dir = path.resolve(start);
  let firstPackage = null;
  for (;;) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg)) {
      firstPackage = firstPackage ?? dir;
      try {
        if (JSON.parse(fs.readFileSync(pkg, 'utf8')).workspaces) return dir;
      } catch { /* not JSON: keep walking */ }
    }
    const up = path.dirname(dir);
    if (up === dir) return firstPackage ?? path.resolve(start);
    dir = up;
  }
}

const heldHere = new Map();

// A synchronous pause, for the few milliseconds a contender waits for a writer
// that has created the file and not yet written its holder into it.
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Takes the lock for this process, or throws the refusal. Returns a release
 * function (idempotent). A process that already holds it, or one the holder
 * started (its token in the environment), passes through.
 *
 * Taking it is atomic: the file is created exclusively, and nothing ever
 * removes a lock but its own holder.
 * @param {{ owner: string, start: string, env?: NodeJS.ProcessEnv, pid?: number, isAlive?: (pid: number) => boolean }} opts
 */
function acquireBuildLock({ owner, start, env = process.env, pid = process.pid, isAlive = isProcessAlive }) {
  const file = env[BUILD_LOCK_FILE_ENV] || path.join(workspaceRoot(start), LOCK_NAME);
  const mine = heldHere.get(file);
  if (mine) {
    mine.count += 1;
    return releaser(file, mine);
  }
  const token = crypto.randomBytes(16).toString('hex');
  const content = JSON.stringify({ pid, token, owner, startedAt: new Date().toISOString() }) + '\n';
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      fs.writeFileSync(file, content, { flag: 'wx' });
      const entry = { count: 1, token, owned: true };
      heldHere.set(file, entry);
      process.once('exit', () => { removeIfMine(file, entry); });
      return releaser(file, entry);
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
    }
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') continue; // released between the two: try again
      throw err;
    }
    const existing = parseLock(raw);
    if (!existing) {
      // A writer between creating the file and writing it: give it a moment.
      pause(20);
      continue;
    }
    const action = lockDecision({ existing, token: env[BUILD_LOCK_TOKEN_ENV], pid, isAlive });
    if (action === 'refuse') throw refusal(refusalMessage(existing, file));
    if (action === 'stale') throw refusal(staleMessage(existing, file));
    const entry = { count: 1, token: existing.token, owned: false };
    heldHere.set(file, entry);
    return releaser(file, entry);
  }
  throw refusal(`build refused: ${file} is unreadable. If no build is running, delete it and run again.`);
}

function releaser(file, entry) {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    entry.count -= 1;
    if (entry.count > 0) return;
    removeIfMine(file, entry);
  };
}

// The file goes only while it still carries this holder's token.
function removeIfMine(file, entry) {
  if (heldHere.get(file) === entry) heldHere.delete(file);
  if (!entry.owned) return;
  try {
    const now = parseLock(fs.readFileSync(file, 'utf8'));
    if (now && now.token === entry.token) fs.rmSync(file, { force: true });
  } catch { /* already gone */ }
}

/** Runs `fn` while holding the lock. */
async function withBuildLock(opts, fn) {
  const release = acquireBuildLock(opts);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** The path of the lock a process starting at `start` would take. */
function lockFile(start, env = process.env) {
  return env[BUILD_LOCK_FILE_ENV] || path.join(workspaceRoot(start), LOCK_NAME);
}

/** The lock file's current holder, or null. */
function readLock(file) {
  try {
    return parseLock(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

module.exports = {
  LOCK_NAME, BUILD_LOCK_TOKEN_ENV, BUILD_LOCK_FILE_ENV,
  lockDecision, exitIfRefused, parseLock, refusalMessage, staleMessage, isProcessAlive, workspaceRoot,
  acquireBuildLock, withBuildLock, lockFile, readLock,
};
