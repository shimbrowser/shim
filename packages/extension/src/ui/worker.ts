// The pages' one way to the worker: each call answers its value or throws the
// worker's own words, so a page shows `err.message` as it is.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ToWorker, WorkerAnswer, ShimSummary, RemovingShim, VaultView, BridgeStatus, SessionView, VersionSummary } from '../messages';
import type { ExtensionMode } from '../capabilities';
import type { SettingsPageField } from '../settings';
import type { GrantView } from '../credential-grants';
import type { PendingConsent } from '../attach-consent';

export function ask(msg: ToWorker): Promise<WorkerAnswer> {
  return chrome.runtime.sendMessage(msg);
}

/** Sends `msg` and answers the success, or throws the worker's error. */
export async function act(msg: ToWorker): Promise<WorkerAnswer & { ok: true }> {
  const answer = await ask(msg);
  if (!answer || typeof answer !== 'object') throw new Error('Shim for Chrome didn’t answer.');
  if (!answer.ok) throw new Error(answer.error);
  return answer;
}

function field<T>(answer: object, key: string): T {
  if (!(key in answer)) throw new Error('Shim for Chrome answered something unexpected.');
  return (answer as Record<string, unknown>)[key] as T;
}

export const worker = {
  async shims(): Promise<{ mode: ExtensionMode; shims: ShimSummary[]; removing: RemovingShim[] }> {
    const a = await act({ type: 'shims.list' });
    const removing = 'removing' in a && Array.isArray(a.removing) ? a.removing : [];
    return { mode: field<ExtensionMode>(a, 'mode'), shims: field<ShimSummary[]>(a, 'shims'), removing };
  },
  async mode(): Promise<{ mode: ExtensionMode; vault: boolean }> {
    const a = await act({ type: 'mode' });
    return { mode: field<ExtensionMode>(a, 'mode'), vault: 'vault' in a && a.vault === true };
  },
  vault: async (): Promise<VaultView> => field<VaultView>(await act({ type: 'vault.status' }), 'vault'),
  bridge: async (): Promise<BridgeStatus> => field<BridgeStatus>(await act({ type: 'bridge.status' }), 'bridge'),
  sessions: async (): Promise<SessionView[]> => field<SessionView[]>(await act({ type: 'sessions.list' }), 'sessions'),
  versions: async (id: string): Promise<VersionSummary[]> => field<VersionSummary[]>(await act({ type: 'shims.versions', id }), 'versions'),
  async fields(id: string): Promise<{ name: string; fields: SettingsPageField[] }> {
    const a = await act({ type: 'settings.fields', id });
    return { name: field<string>(a, 'name'), fields: field<SettingsPageField[]>(a, 'fields') };
  },
  grants: async (id: string): Promise<GrantView[]> => field<GrantView[]>(await act({ type: 'grants.list', id }), 'grants'),
  pending: async (): Promise<PendingConsent[]> => field<PendingConsent[]>(await act({ type: 'attach.pending' }), 'pending'),
  async exportFile(id: string, withData = false): Promise<{ file: string; fileName: string }> {
    const a = await act({ type: 'shims.export', id, withData });
    return { file: field<string>(a, 'file'), fileName: field<string>(a, 'fileName') };
  },
};

/** Hands the user a file from this page: a Blob link, clicked. */
export function download(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type Loaded<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'failed'; error: string };

/**
 * Loads `load()`, and again on `reload()` or when `load` changes (give it a
 * useCallback), keeping the last value showing while a reload is in flight.
 * Answers arriving out of order never replace a newer one.
 */
export function useLoad<T>(load: () => Promise<T>): [Loaded<T>, () => void] {
  const [loaded, setLoaded] = useState<Loaded<T>>({ state: 'loading' });
  const seq = useRef(0);
  const run = useCallback(() => {
    const mine = ++seq.current;
    load().then(
      (value) => { if (mine === seq.current) setLoaded({ state: 'ready', value }); },
      (err: unknown) => { if (mine === seq.current) setLoaded({ state: 'failed', error: errorText(err) }); },
    );
  }, [load]);
  useEffect(() => { run(); }, [run]);
  return [loaded, run];
}

/** Runs an action with its own busy flag and error, for a button. */
export function useAction(): { busy: boolean; error: string | null; run: (fn: () => Promise<unknown>) => Promise<boolean>; clear: () => void } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run, clear: () => setError(null) };
}
