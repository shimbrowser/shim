// Shim for Chrome's settings page (settings.html): every shim, a shim's own
// page, adding one, and the extension's settings, in one page laid out like
// the Shim browser's Settings. The section is in the address (route.ts).
// Everything it shows is data from the worker, rendered as text.

import { StrictMode, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { RemovingShim } from '../messages';
import { Button } from '../ui/components/button';
import { ErrorLine } from '../ui/parts';
import { act, useAction, useLoad, worker } from '../ui/worker';
import { AboutPage } from './about-page';
import { AddShim } from './add-shim';
import { AgentsPage } from './agents-page';
import { AllShims } from './all-shims';
import { parseRoute, routeHash, type Route } from './route';
import { ScriptsPage } from './scripts-page';
import { SettingsShell, SectionHeading, sectionLabel } from './shell';
import { ShimPage } from './shim-page';
import { VaultPage } from './vault-page';

function currentRoute(): Route {
  return parseRoute(location.search, location.hash);
}

function App() {
  const [route, setRoute] = useState<Route>(currentRoute);
  const go = useCallback((next: Route) => {
    // The old query addresses (?shim=, ?vault) give way to the hash once the page moves.
    history.pushState(null, '', `${location.pathname}${routeHash(next)}`);
    setRoute(next);
    window.scrollTo(0, 0);
  }, []);
  useEffect(() => {
    const onChange = (): void => { setRoute(currentRoute()); };
    window.addEventListener('hashchange', onChange);
    window.addEventListener('popstate', onChange);
    return () => { window.removeEventListener('hashchange', onChange); window.removeEventListener('popstate', onChange); };
  }, []);
  useEffect(() => { document.title = `${sectionLabel(route.section)} · Shim for Chrome`; }, [route.section]);

  const loadShims = useCallback(() => worker.shims(), []);
  const [shims, reloadShims] = useLoad(loadShims);
  const loadVault = useCallback(() => worker.vault().catch(() => null), []);
  const [vault, reloadVault] = useLoad(loadVault);
  const reload = useCallback(() => { reloadShims(); reloadVault(); }, [reloadShims, reloadVault]);
  // Back from chrome://extensions or another tab: what's installed, the mode and the vault may have moved.
  useEffect(() => {
    const onFocus = (): void => { reload(); };
    window.addEventListener('focus', onFocus);
    return () => { window.removeEventListener('focus', onFocus); };
  }, [reload]);

  // Add a shim: the picker, or a file dropped anywhere on the page.
  const [file, setFile] = useState<File | null>(null);
  // Leaving Add a shim forgets the file, so coming back starts afresh rather than
  // offering it again; its "Show me how" (User scripts) keeps it, to try again on return.
  useEffect(() => { if (route.section !== 'add' && route.section !== 'scripts') setFile(null); }, [route.section]);
  const picker = useRef<HTMLInputElement>(null);
  const pick = useCallback(() => { picker.current?.click(); }, []);
  const take = useCallback((f: File) => { setFile(f); go({ section: 'add' }); }, [go]);
  const [dropping, setDropping] = useState(false);
  useEffect(() => {
    let depth = 0;
    const hasFile = (e: DragEvent): boolean => [...(e.dataTransfer?.types ?? [])].includes('Files');
    const enter = (e: DragEvent): void => { if (!hasFile(e)) return; depth += 1; setDropping(true); };
    const leave = (e: DragEvent): void => { if (!hasFile(e)) return; depth = Math.max(0, depth - 1); if (!depth) setDropping(false); };
    const over = (e: DragEvent): void => { if (hasFile(e)) e.preventDefault(); };
    const drop = (e: DragEvent): void => {
      if (!hasFile(e)) return;
      e.preventDefault();
      depth = 0;
      setDropping(false);
      const f = e.dataTransfer?.files[0];
      if (f) take(f);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragleave', leave);
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, [take]);

  // Remove is immediate, with Undo for a while.
  // Every removal Undo can still reach, from the worker, so one made in the
  // popup or another tab shows here too; look again when the first one ends.
  const removing = shims.state === 'ready' ? shims.value.removing : [];
  const firstEnd = removing.length ? Math.min(...removing.map((r) => r.until)) : null;
  useEffect(() => {
    if (firstEnd === null) return;
    const t = setTimeout(reload, Math.max(0, firstEnd - Date.now()) + 250);
    return () => { clearTimeout(t); };
  }, [firstEnd, reload]);

  const list = shims.state === 'ready' ? shims.value.shims : null;
  const mode = shims.state === 'ready' ? shims.value.mode : 'declarative';
  const vaultView = vault.state === 'ready' ? vault.value : null;

  let body: ReactNode;
  if (shims.state === 'failed') {
    body = <><SectionHeading icon="warning" title="Shim for Chrome isn’t responding" /><ErrorLine error={shims.error} /></>;
  } else if (!list) {
    body = null;
  } else {
    switch (route.section) {
      case 'shims':
        body = <AllShims shims={list} go={go} reload={reload} dropping={dropping} onPickFile={pick} />;
        break;
      case 'shim': {
        const shim = list.find((s) => s.id === route.id);
        body = shim
          ? <ShimPage key={shim.id} shim={shim} go={go} reload={reload} onRemoved={() => { reload(); go({ section: 'shims' }); }} />
          : <><SectionHeading icon="shims" title="That shim isn’t here" /><Button variant="secondary" onClick={() => { go({ section: 'shims' }); }}>All shims</Button></>;
        break;
      }
      case 'add':
        body = <AddShim file={file} onPickFile={pick} go={go} reload={reload} />;
        break;
      case 'vault':
        body = vaultView ? <VaultPage view={vaultView} reload={reload} /> : <SectionHeading icon="lock" title="Secrets vault" />;
        break;
      case 'agents':
        body = <AgentsPage />;
        break;
      case 'scripts':
        body = <ScriptsPage mode={mode} shims={list} />;
        break;
      case 'about':
        body = <AboutPage />;
        break;
    }
  }

  return (
    <SettingsShell route={route} go={go} shims={list} vaultEnabled={vaultView?.enabled === true}>
      {body}
      <input
        ref={picker}
        id="add-file"
        type="file"
        accept=".shim,application/json"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) take(f);
        }}
      />
      {removing.length > 0 && (
        <div className="fixed bottom-5 left-1/2 flex -translate-x-1/2 flex-col gap-2">
          {removing.map((r) => <RemovedToast key={r.id} shim={r} onUndone={reload} />)}
        </div>
      )}
    </SettingsShell>
  );
}

function RemovedToast({ shim, onUndone }: { shim: RemovingShim; onUndone: () => void }) {
  const undo = useAction();
  return (
    <div role="status" className="flex items-center gap-3 rounded-md bg-surface-raised px-3.5 py-2.5 text-md shadow-float ring-1 ring-border-soft">
      <span>Removed “{shim.name}”</span>
      <Button data-undo variant="link" size="sm" disabled={undo.busy} onClick={() => { void undo.run(() => act({ type: 'shims.undoRemove', id: shim.id })).then((ok) => { if (ok) onUndone(); }); }}>
        Undo
      </Button>
      <ErrorLine error={undo.error} />
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<StrictMode><App /></StrictMode>);
