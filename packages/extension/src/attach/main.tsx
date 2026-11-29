// The agent request window: what a coding agent's session asks before it
// opens, answered here and nowhere else. The worker lists the requests waiting
// (attach.pending) and takes each answer (attach.answer); this page shows
// them and, on allow, first asks Chrome for the site access the session still
// needs (the click is the gesture Chrome requires), then sends the answer.
// The worker closes the window once nothing waits.

import { StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { PendingConsent } from '../attach-consent';
import { Button } from '../ui/components/button';
import { Icon, type IconName } from '../ui/icons';
import { ErrorLine, SiteIcon } from '../ui/parts';
import { act, errorText, worker } from '../ui/worker';

const POLL_MS = 500;

function hostOf(url: string | null | undefined): string {
  if (!url) return '';
  try { return new URL(url).hostname; } catch { return ''; }
}

function patternHost(pattern: string): string {
  return pattern.replace(/^\*:\/\//, '').replace(/\/\*$/, '').replace(/^\*\./, '');
}

function Attach() {
  const [pending, setPending] = useState<PendingConsent[] | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = (): void => {
      worker.pending().then((p) => { if (live) setPending(p); }, () => undefined).finally(() => {
        if (live) timer = setTimeout(poll, POLL_MS);
      });
    };
    poll();
    return () => { live = false; clearTimeout(timer); };
  }, []);

  if (pending === null) return null;
  if (pending.length === 0) {
    return (
      <div id="none" className="flex flex-col items-center px-4.5 py-9 text-center">
        <span className="text-text-faint"><Icon name="agent" size={22} /></span>
        <div className="mt-2 text-md font-semibold">Nothing waiting</div>
        <div className="text-sm text-text-soft">This window closes on its own.</div>
      </div>
    );
  }
  return (
    <div id="cards">
      {pending.map((p) => <Request key={p.id} request={p} />)}
    </div>
  );
}

function Request({ request: p }: { request: PendingConsent }) {
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [explain, setExplain] = useState(false);
  const newShim = !p.shimId;
  const tabHost = hostOf(p.url) || p.scope;

  const answer = (choice: 'allow-once' | 'allow-host' | 'deny'): void => {
    // Chrome's prompt needs this click: the request comes first, nothing awaited before it.
    const asked = choice !== 'deny' && p.missingOrigins.length ? chrome.permissions.request({ origins: p.missingOrigins }) : null;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        if (asked && !(await asked)) {
          await act({ type: 'attach.answer', id: p.id, answer: 'deny' });
          setStatus('The site wasn’t allowed, so the session was denied.');
          return;
        }
        await act({ type: 'attach.answer', id: p.id, answer: choice });
        setStatus(choice === 'deny' ? 'Denied' : 'Allowed');
      } catch (err) {
        setError(`Too late: ${errorText(err)}`);
      } finally {
        setBusy(false);
      }
    })();
  };

  return (
    <section className="card border-b border-border-soft p-4.5 last:border-b-0" aria-label={`${p.agent} request`}>
      <div className="mb-3.5 flex items-start gap-3">
        <span className="grid size-9 flex-none place-items-center rounded-md bg-highlight text-highlight-deep"><Icon name="agent" size={18} /></span>
        <div className="min-w-0">
          <h1 className="name m-0 text-lg font-semibold tracking-heading">{p.agent} wants to {p.openUrl ? (newShim ? 'make a new shim' : 'open a page') : newShim ? 'make a new shim here' : 'work on this tab'}</h1>
          <div className="text-sm text-text-soft">Asked just now</div>
        </div>
      </div>
      <div className="overflow-hidden rounded-md border border-border bg-surface-raised">
        {p.openUrl
          ? <Fact lead={<SiteIcon host={hostOf(p.openUrl)} />} label="Opens a new tab">{p.openUrl.replace(/^https?:\/\//, '')}</Fact>
          : <Fact lead={<SiteIcon host={tabHost} />} label="Tab">{p.title ? `${p.title} — ${tabHost}` : (p.url ?? tabHost)}</Fact>}
        <Fact icon="shims" label={newShim ? 'New shim' : 'Shim'}>{p.shimName}</Fact>
        {p.intent.trim() && <Fact icon="intent" label="What it wants to do"><span className="intent whitespace-pre-wrap">{p.intent}</span></Fact>}
        {p.missingOrigins.length > 0 && <Fact icon="globe" label="Also allows">Shim for Chrome to run on {p.missingOrigins.map(patternHost).join(', ')}</Fact>}
      </div>
      <div className="mb-3.5 mt-3 flex items-start gap-2 text-sm text-text-soft">
        <span className="mt-px grid text-danger"><Icon name="warning" size={14} /></span>
        <span className="warn">
          While it’s connected it can act as you on this page, signed in as you.{' '}
          {explain
            ? 'It can run code in the page and take real actions before anything is saved. Discarding its work doesn’t undo those.'
            : <button type="button" className="cursor-pointer border-0 bg-transparent p-0 font-ui text-sm text-text-soft underline focus-ring" onClick={() => { setExplain(true); }}>What does this mean?</button>}
        </span>
      </div>
      {status ? <div className="text-md font-medium">{status}</div> : (
        <div className="actions flex flex-col gap-2">
          <Button variant="primary" disabled={busy} onClick={() => { answer('allow-once'); }}>Allow this session</Button>
          {!p.openUrl && <Button variant="secondary" disabled={busy} onClick={() => { answer('allow-host'); }}>Allow on {p.scope} until Chrome restarts</Button>}
          <Button variant="ghost" disabled={busy} onClick={() => { answer('deny'); }}>Deny</Button>
        </div>
      )}
      <ErrorLine error={error} className="mt-2" />
    </section>
  );
}

function Fact({ icon, lead, label, children }: { icon?: IconName; lead?: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2.5 border-t border-border-soft px-3 py-2.25 first:border-t-0">
      <span className="mt-0.5 grid text-text-soft">{lead ?? (icon && <Icon name={icon} size={14} />)}</span>
      <div className="min-w-0 flex-1">
        <div className="text-xs text-text-faint">{label}</div>
        <div className="break-words text-md">{children}</div>
      </div>
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<StrictMode><Attach /></StrictMode>);
