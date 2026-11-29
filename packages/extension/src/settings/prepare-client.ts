// Reading a .shim file for Add a shim: the preparation (parse, lint,
// preflight against a mode) runs in the sandboxed prepare.html frame the
// settings page holds, since this page's CSP permits no eval and the
// handler-module check needs it.

import type { PreparedInstall, InstallRefusal } from '../install';
import type { ExtensionMode } from '../capabilities';
import { isPrepareAnswer, PREPARE_READY, PREPARE_PING, type PrepareRequest } from '../prepare';

const PREPARE_TIMEOUT_MS = 15_000;
const PING_EVERY_MS = 100;

function sandbox(): HTMLIFrameElement {
  const frame = document.getElementById('prepare');
  if (!(frame instanceof HTMLIFrameElement)) throw new Error('The install check is missing from this page.');
  return frame;
}

// The frame may have run before this script loaded and its one unsolicited
// readiness message be lost, so readiness is the parent's to ask for: a ping
// every so often until the frame answers, inside the same deadline as the
// check itself.
let sandboxReady = false;
window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (event.source !== sandbox().contentWindow) return;
  const data = event.data as { type?: unknown } | null;
  if (data?.type === PREPARE_READY) sandboxReady = true;
});

function waitForSandbox(deadline: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (sandboxReady) { resolve(); return; }
      if (Date.now() >= deadline) { reject(new Error('The install check didn’t start.')); return; }
      // The sandbox has an opaque origin, so the target origin is the
      // wildcard; the frame is ours and answers only its parent.
      sandbox().contentWindow?.postMessage({ type: PREPARE_PING }, '*');
      setTimeout(tick, PING_EVERY_MS);
    };
    tick();
  });
}

let lastToken = 0;

/** Prepares `text` against `mode`. Answers are matched by token, so a slower earlier file never answers a later one. */
export async function prepare(text: string, mode: ExtensionMode, vault: boolean): Promise<PreparedInstall | InstallRefusal> {
  const token = ++lastToken;
  const deadline = Date.now() + PREPARE_TIMEOUT_MS;
  await waitForSandbox(deadline);
  const frame = sandbox();
  return new Promise((resolve, reject) => {
    const done = (): void => {
      clearTimeout(timer);
      window.removeEventListener('message', onAnswer);
    };
    const onAnswer = (event: MessageEvent<unknown>): void => {
      if (event.source !== frame.contentWindow || !isPrepareAnswer(event.data) || event.data.token !== token) return;
      done();
      resolve(event.data.result);
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error('The install check didn’t answer.'));
    }, Math.max(0, deadline - Date.now()));
    window.addEventListener('message', onAnswer);
    const request: PrepareRequest = { type: 'prepare', token, text, mode, vault };
    frame.contentWindow?.postMessage(request, '*');
  });
}
