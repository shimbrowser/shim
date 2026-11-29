// Add a shim: a .shim file (picked, or dropped anywhere on the page) is read
// in the sandboxed check, then shown for review: what it is, where it runs,
// whether it runs code, what it calls and which keys it sends where. Adding
// asks Chrome for exactly those sites in the same click, then hands the
// prepared install to the worker. It approves no key: each is approved where
// it's entered, on the shim's page. A shim this browser can't run yet says why and how.

import { useEffect, useState } from 'react';
import type { PreparedInstall } from '../install';
import { placedFields } from '../credential-grants';
import { Button } from '../ui/components/button';
import { Checkbox } from '../ui/components/checkbox';
import { Spinner } from '../ui/components/spinner';
import { Icon, type IconName } from '../ui/icons';
import { hostsLabel, sentToText } from '../ui/model';
import { Callout, ErrorLine, SettingsBlock, SettingsCard, SettingsRow, SiteIcon } from '../ui/parts';
import { act, errorText, useAction, worker } from '../ui/worker';
import { prepare } from './prepare-client';
import type { Route } from './route';
import { SectionHeading } from './shell';

type Step =
  | { kind: 'empty' }
  | { kind: 'reading'; fileName: string }
  | { kind: 'review'; fileName: string; prepared: PreparedInstall }
  | { kind: 'blocked'; fileName: string; prepared: PreparedInstall; problems: string[] }
  | { kind: 'refused'; fileName: string; message: string; problems: string[] }
  | { kind: 'done'; id: string; name: string; host: string; needsKey: boolean };

export function AddShim({ file, onPickFile, go, reload }: { file: File | null; onPickFile: () => void; go: (route: Route) => void; reload: () => void }) {
  const [step, setStep] = useState<Step>({ kind: 'empty' });

  useEffect(() => {
    if (!file) { setStep({ kind: 'empty' }); return; }
    let live = true;
    setStep({ kind: 'reading', fileName: file.name });
    void read(file).then((next) => { if (live) setStep(next); });
    return () => { live = false; };
  }, [file]);

  return (
    <>
      <SectionHeading icon="plus" title="Add a shim" />
      {step.kind === 'empty' && <DropZone onPickFile={onPickFile} />}
      {step.kind === 'reading' && <div id="add-reading" className="flex items-center gap-2 px-1 text-md text-text-soft"><Spinner size={14} />Reading {step.fileName}…</div>}
      {step.kind === 'refused' && (
        <>
          <Callout id="add-refused" tone="danger" icon="warning" title={`Can’t add ${step.fileName}`}>{step.message}</Callout>
          <Details problems={step.problems} />
          <div className="mt-4"><Button variant="secondary" onClick={onPickFile}>Choose another file</Button></div>
        </>
      )}
      {(step.kind === 'review' || step.kind === 'blocked') && (
        <ShimCard prepared={step.prepared} fileName={step.fileName} />
      )}
      {step.kind === 'blocked' && (
        <>
          <Callout
            id="add-blocked"
            icon="user-scripts"
            title="Turn on user scripts to add this shim"
            actions={(
              <>
                <Button variant="primary" size="sm" onClick={() => { go({ section: 'scripts' }); }}>Show me how</Button>
                <Button variant="secondary" size="sm" onClick={() => { if (file) { setStep({ kind: 'reading', fileName: file.name }); void read(file).then(setStep); } }}>Try again</Button>
              </>
            )}
          >
            It runs code, and Chrome keeps that off for Shim for Chrome until you allow user scripts.
          </Callout>
          <Details problems={step.problems} />
        </>
      )}
      {step.kind === 'review' && <Review prepared={step.prepared} onCancel={() => { setStep({ kind: 'empty' }); }} onAdded={(done) => { reload(); setStep(done); }} onSetUp={(id) => { reload(); go({ section: 'shim', id }); }} />}
      {step.kind === 'done' && <Done step={step} go={go} onAnother={onPickFile} />}
    </>
  );
}

async function read(file: File): Promise<Step> {
  try {
    const text = await file.text();
    const { mode, vault } = await worker.mode();
    const outcome = await prepare(text, mode, vault);
    if (outcome.ok) return { kind: 'review', fileName: file.name, prepared: outcome };
    // Refused for what this mode can't run: if user scripts would run it, that's the way on.
    if (outcome.error === 'unsupported' && mode !== 'full') {
      const inFull = await prepare(text, 'full', vault);
      if (inFull.ok) return { kind: 'blocked', fileName: file.name, prepared: inFull, problems: outcome.problems };
    }
    return {
      kind: 'refused',
      fileName: file.name,
      message: outcome.error === 'unsupported' ? 'It needs something Shim for Chrome can’t run. The Shim browser can.' : 'The file couldn’t be read as a shim.',
      problems: outcome.problems,
    };
  } catch (err) {
    return { kind: 'refused', fileName: file.name, message: errorText(err), problems: [] };
  }
}

function DropZone({ onPickFile }: { onPickFile: () => void }) {
  return (
    <button
      type="button"
      id="add-drop"
      className="flex w-full cursor-pointer flex-col items-center gap-2 rounded-lg border-2 border-dashed border-border bg-surface-raised px-10 py-14 text-center font-ui hover:border-accent focus-ring"
      onClick={onPickFile}
    >
      <span className="grid size-12 place-items-center rounded-full bg-surface-sunken text-text-soft"><Icon name="upload" size={22} /></span>
      <span className="mt-1 text-lg font-semibold text-text">Choose a .shim file, or drop it here</span>
      <span className="max-w-95 text-md text-text-soft">A .shim file is a shim exported from the Shim browser or saved by Claude Code.</span>
    </button>
  );
}

function Details({ problems }: { problems: string[] }) {
  if (!problems.length) return null;
  return (
    <details id="add-details" className="mt-3 text-sm text-text-soft">
      <summary className="ml-1 cursor-pointer">Technical details ({problems.length})</summary>
      <ul className="mb-0 mt-2 pl-5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
    </details>
  );
}

function ShimCard({ prepared, fileName }: { prepared: PreparedInstall; fileName: string }) {
  const description = typeof prepared.spec.description === 'string' && prepared.spec.description.trim()
    ? prepared.spec.description.trim()
    : typeof prepared.envelope.intent === 'string' ? prepared.envelope.intent : '';
  return (
    <div className="mb-6 flex items-start gap-3.5 rounded-lg border border-border bg-surface-raised p-4.5">
      <SiteIcon host={prepared.hosts[0] ?? ''} size={36} />
      <div className="min-w-0 flex-1">
        <div id="add-name" className="text-xl font-semibold tracking-heading">{prepared.name}</div>
        {description && <div className="mt-0.5 text-md text-text-soft">{description}</div>}
        <div className="mt-2 flex items-center gap-1.5 text-sm text-text-faint"><Icon name="file" size={12} />{fileName}</div>
      </div>
    </div>
  );
}

/** The hosts a shim declares it calls (`fetch:<host>`), beyond its own sites. */
function fetchHosts(prepared: PreparedInstall): string[] {
  return (prepared.spec.permissions ?? []).filter((p) => p.startsWith('fetch:')).map((p) => p.slice('fetch:'.length)).filter(Boolean);
}

function Review({ prepared, onCancel, onAdded, onSetUp }: { prepared: PreparedInstall; onCancel: () => void; onAdded: (done: Extract<Step, { kind: 'done' }>) => void; onSetUp: (id: string) => void }) {
  const secrets = placedFields(prepared.spec);
  const [setUpKey, setSetUpKey] = useState(true);
  const action = useAction();
  const runsCode = Object.keys(prepared.handlers).length > 0;
  const sites = hostsLabel(prepared.hosts);
  const items: Array<{ icon: IconName; title: string; detail: string; warn?: boolean }> = [
    // Every site, in full: this is what the person approves, and Chrome may not ask again for one it already has.
    { icon: 'globe', title: `Runs on ${prepared.hosts.join(', ')}`, detail: 'Only there. Chrome will ask you to allow it.' },
    ...(runsCode ? [{ icon: 'code' as const, title: 'Runs code on the page', detail: `It can read and change ${sites} while you browse it.`, warn: true }] : []),
    ...fetchHosts(prepared).map((host) => ({ icon: 'service' as const, title: `Calls ${host}`, detail: 'It can send requests there from the page.' })),
    ...secrets.map((f) => ({
      icon: 'key' as const,
      // The label is the shim's own words: shown as its name for the key, apart from what Shim for Chrome says.
      title: `Sends a key to ${hostOf(f.use.origin)}`,
      detail: `The shim calls it “${f.label}”. ` + sentToText({ origin: f.use.origin, placement: f.use.header !== undefined ? { header: f.use.header } : { query: f.use.query ?? '' }, format: f.use.format }),
    })),
    // A file exported with its data brings what the shim saved there; its handlers read it once added.
    ...(prepared.userData.length > 0 ? [{
      icon: 'download' as const,
      title: 'Comes with saved data',
      detail: `${prepared.userData.length} ${prepared.userData.length === 1 ? 'item' : 'items'} it saved where it was exported. It can read ${prepared.userData.length === 1 ? 'it' : 'them'} once added.`,
    }] : []),
  ];

  // Adding approves no key: each one is approved where it's entered, on the
  // shim's page, with its destination beside it. "Set up right after adding"
  // only goes there straight away.
  const add = (): void => {
    // Chrome's prompt needs this click: the request comes first, nothing awaited before it.
    const asked = chrome.permissions.request({ origins: prepared.matchPatterns });
    void action.run(async () => {
      if (!(await asked)) throw new Error('Chrome didn’t allow the sites, so the shim wasn’t added.');
      const answer = await act({ type: 'install.commit', prepared, provenance: { source: 'file' } });
      const id = 'id' in answer && typeof answer.id === 'string' ? answer.id : '';
      if (id && secrets.length > 0 && setUpKey) { onSetUp(id); return; }
      onAdded({ kind: 'done', id, name: prepared.name, host: prepared.hosts[0] ?? '', needsKey: secrets.length > 0 });
    });
  };

  return (
    <>
      <SettingsBlock id="add-review" title="What it can do" icon="shield">
        <SettingsCard>
          {items.map((item) => (
            <SettingsRow
              key={item.title}
              lead={<span className={item.warn ? 'grid size-8 flex-none place-items-center rounded-sm bg-highlight text-highlight-deep' : 'grid size-8 flex-none place-items-center rounded-sm bg-surface-sunken text-text-soft'}><Icon name={item.icon} size={16} /></span>}
              label={item.title}
              description={item.detail}
            />
          ))}
        </SettingsCard>
      </SettingsBlock>
      <div className="mt-1 flex items-center gap-2">
        {secrets.length > 0 && (
          <label className="flex flex-1 cursor-pointer items-center gap-2 text-md">
            <Checkbox id="add-setup-key" checked={setUpKey} onCheckedChange={(v) => { setSetUpKey(v === true); }} />
            Set up the {secrets.length === 1 ? 'API key' : 'API keys'} right after adding
          </label>
        )}
        <span className="flex-1" />
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button id="add-commit" variant="primary" disabled={action.busy} onClick={add}>{secrets.length > 0 && setUpKey ? 'Add and set up' : 'Add shim'}</Button>
      </div>
      <ErrorLine error={action.error} className="mt-2 text-right" />
    </>
  );
}

/** A shim's site as an address: http for a local or ported host (a dev server), https otherwise. */
export function siteUrl(host: string): string {
  const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(host) || /:\d+$/.test(host);
  return `${local ? 'http' : 'https'}://${host}/`;
}

function hostOf(origin: string): string {
  try { return new URL(origin).host; } catch { return origin; }
}

function Done({ step, go, onAnother }: { step: Extract<Step, { kind: 'done' }>; go: (route: Route) => void; onAnother: () => void }) {
  const site = step.host.replace(/^\*\./, '');
  return (
    <div id="add-done" className="flex flex-col items-center px-0 pb-2 pt-10 text-center">
      <span className="grid size-14 place-items-center rounded-full bg-success-soft text-success-deep"><Icon name="check" size={26} /></span>
      <div className="mt-3.5 text-display font-semibold tracking-heading">{step.name} is added</div>
      <div className="mt-1.5 max-w-105 text-md text-text-soft">
        {step.needsKey ? 'It needs your API key before it can do what it says. You’ll set a vault passphrase the first time.' : `It runs on ${site} from the next page load.`}
      </div>
      <div className="mt-4.5 flex gap-2">
        {step.needsKey && step.id && <Button variant="primary" onClick={() => { go({ section: 'shim', id: step.id }); }}><Icon name="key" size={14} />Set up API key</Button>}
        {!step.needsKey && step.id && <Button variant="primary" onClick={() => { go({ section: 'shim', id: step.id }); }}>Open its page</Button>}
        {site && <Button variant="secondary" onClick={() => { void chrome.tabs.create({ url: siteUrl(site) }); }}><Icon name="external" size={14} />Open {site}</Button>}
      </div>
      <button type="button" className="mt-3.5 cursor-pointer border-0 bg-transparent p-0 font-ui text-sm text-text-soft underline focus-ring" onClick={onAnother}>Add another shim</button>
    </div>
  );
}
