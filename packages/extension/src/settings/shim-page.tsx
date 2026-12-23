// One shim's page: its switch and ⋯ in the header, what it is and where it
// runs, whatever waits on the person (a callout), its API keys (where each
// is sent, saved and approved), its settings, and its history with Restore.
// The shim's own words (its name, labels, help) are shown as text; what Shim
// for Chrome says about a key (where it goes, whether it is approved) is said
// apart from them.

import { useCallback, useState, type ReactNode } from 'react';
import type { ShimSummary, VaultView } from '../messages';
import type { SettingsPageField } from '../settings';
import type { GrantView } from '../credential-grants';
import { selectValue } from '../settings';
import { Button } from '../ui/components/button';
import { Input } from '../ui/components/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/components/select';
import { Switch } from '../ui/components/switch';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/components/dropdown-menu';
import { Icon } from '../ui/icons';
import { fixPrompt, historyRows, hostsLabel, sentToText, shimStatus } from '../ui/model';
import { Callout, ErrorLine, SettingsBlock, SettingsCard, SettingsRow, SiteIcon, StatusText } from '../ui/parts';
import { UnlockForm, UnlockScope } from '../ui/vault-forms';
import { act, download, useAction, useLoad, worker } from '../ui/worker';
import { PasteSettings, pasteFields } from './paste-settings';
import { matchPatternsForHosts } from '../match-patterns';
import type { Route } from './route';

interface ShimDetail {
  fields: SettingsPageField[];
  grants: GrantView[];
  vault: VaultView | null;
  versions: Awaited<ReturnType<typeof worker.versions>>;
  stamp: string;
}

export function ShimPage({ shim, go, reload, onRemoved }: { shim: ShimSummary; go: (route: Route) => void; reload: () => void; onRemoved: (shim: ShimSummary) => void }) {
  // What the summary says about the shim: when it changes (a new version, a
  // switch, a key saved elsewhere) the details load again.
  const stamp = `${shim.version}:${shim.enabled}:${shim.needsSetup}:${shim.waitingForVault}`;
  const load = useCallback(async (): Promise<ShimDetail> => {
    const [{ fields }, versions, vault] = await Promise.all([worker.fields(shim.id), worker.versions(shim.id), worker.vault().catch(() => null)]);
    const grants = vault?.enabled && fields.some((f) => f.type === 'secret') ? await worker.grants(shim.id) : [];
    return { fields, grants, vault, versions, stamp };
  }, [shim.id, stamp]);
  const [detail, refresh] = useLoad(load);
  const again = (): void => { refresh(); reload(); };
  const toggle = useAction();
  const menu = useAction();
  const [pasting, setPasting] = useState(false);

  const status = shimStatus(shim);
  const d = detail.state === 'ready' ? detail.value : null;
  const secrets = d?.fields.filter((f) => f.type === 'secret') ?? [];
  const plain = d?.fields.filter((f) => f.type !== 'secret') ?? [];
  const held = d?.grants.find((g) => g.state === 'suspended' && g.isSet);

  return (
    <>
      <header className="mb-1.5 flex items-center gap-3">
        <SiteIcon host={shim.hosts[0] ?? ''} size={28} />
        <h1 className="m-0 min-w-0 flex-1 truncate text-display font-semibold tracking-heading">{shim.name}</h1>
        <Switch
          id="shim-enabled"
          checked={shim.enabled && !shim.needsFullMode}
          disabled={shim.needsFullMode || toggle.busy}
          aria-label={`${shim.name} on`}
          onCheckedChange={(on) => { void toggle.run(() => act({ type: 'shims.setEnabled', id: shim.id, enabled: on })).then(again); }}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="icon" size="icon-sm" aria-label="More for this shim"><Icon name="more" size={16} /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => { void menu.run(async () => { const f = await worker.exportFile(shim.id); download(f.fileName, f.file); }); }}>
              <Icon name="download" size={14} />Export .shim file
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => { void menu.run(async () => { const f = await worker.exportFile(shim.id, true); download(f.fileName, f.file); }); }}>
              <Icon name="download" size={14} />Export with data and history
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem danger onSelect={() => { void menu.run(() => act({ type: 'shims.remove', id: shim.id })).then((ok) => { if (ok) onRemoved(shim); }); }}>
              <Icon name="trash" size={14} />Remove
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      <div className="mb-5.5 ml-10 text-md text-text-soft">
        Runs on {hostsLabel(shim.hosts)}{shim.description ? ` · ${shim.description}` : ''}
      </div>
      <ErrorLine error={toggle.error ?? menu.error} className="-mt-3 mb-4 ml-10" />

      <div className="mb-6 flex flex-col gap-3 empty:hidden">
        {shim.needsFullMode && (
          <Callout icon="user-scripts" title="Needs user scripts" actions={<Button size="sm" variant="primary" onClick={() => { go({ section: 'scripts' }); }}>Show me how</Button>}>
            It runs code, and Chrome keeps that off for Shim for Chrome until you allow user scripts.
          </Callout>
        )}
        {!shim.needsFullMode && shim.vault?.overlapping && (
          <Callout icon="warning" title="Not running here">
            Too many shims that run code would need private worlds on the same pages. It overlaps {shim.vault.overlapping.join(', ')}.
          </Callout>
        )}
        {status.bucket === 'setup' && (
          <Callout icon="key" title={shim.setupNeed === 'key' ? 'Needs your API key' : 'Needs setup'}>
            {shim.setupNeed === 'key' ? 'It can’t do what it says until you add its key below.' : 'It can’t do what it says until you fill in its required settings below.'}
          </Callout>
        )}
        {held && (
          <Callout icon="key" title="API key on hold">The shim changed, so its key isn’t being sent until you approve again.</Callout>
        )}
        {shim.review.length > 0 && <ReviewCallout shim={shim} />}
      </div>

      {detail.state === 'failed' && <ErrorLine error={detail.error} className="mb-4" />}
      {shim.intent && (
        <SettingsBlock id="shim-intent" title="Intent" icon="intent">
          <SettingsCard className="whitespace-pre-line px-4 py-3 text-md leading-relaxed text-text">{shim.intent}</SettingsCard>
        </SettingsBlock>
      )}
      {d && secrets.length > 0 && (
        <SettingsBlock title={secrets.length === 1 ? 'API key' : 'API keys'} icon="key">
          <SettingsCard>
            {secrets.map((f) => <SecretRow key={f.key} shimId={shim.id} hosts={shim.hosts} field={f} grant={d.grants.find((g) => g.key === f.key)} vault={d.vault} onChanged={again} go={go} />)}
          </SettingsCard>
        </SettingsBlock>
      )}
      {d && (
        <SettingsBlock
          title="Settings"
          icon="settings"
          actions={d.fields.length > 0 && !pasting
            ? <Button id="paste-open" size="sm" variant="ghost" onClick={() => { setPasting(true); }}><Icon name="clipboard" size={14} />Paste from Shim</Button>
            : undefined}
        >
          {pasting && (
            <PasteSettings
              shimId={shim.id}
              fields={pasteFields(d.fields, d.grants, d.vault)}
              onDone={() => { setPasting(false); again(); }}
              onCancel={() => { setPasting(false); }}
            />
          )}
          {plain.length === 0
            ? <div className="px-1 text-md text-text-faint">This shim has no settings.</div>
            : <SettingsCard>{plain.map((f) => <FieldRow key={`${f.key}:${JSON.stringify(f.value) ?? ''}`} shimId={shim.id} field={f} onChanged={again} />)}</SettingsCard>}
        </SettingsBlock>
      )}
      {d && (
        <SettingsBlock title="History" icon="history">
          <SettingsCard>
            {historyRows(d.versions, shim.version).map((v) => <VersionRow key={v.version} shimId={shim.id} row={v} onRestored={again} />)}
          </SettingsCard>
        </SettingsBlock>
      )}
    </>
  );
}

function ReviewCallout({ shim }: { shim: ShimSummary }) {
  const [copied, setCopied] = useState(false);
  const n = shim.review.length;
  return (
    <Callout
      icon="warning"
      title={`${n} rule${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} review`}
      actions={(
        <Button size="sm" variant="secondary" onClick={() => { void navigator.clipboard.writeText(fixPrompt(shim)).then(() => { setCopied(true); }); }}>
          <Icon name={copied ? 'check' : 'copy'} size={14} />{copied ? 'Copied' : 'Copy fix prompt'}
        </Button>
      )}
    >
      The site changed, and {n === 1 ? 'this rule couldn’t find what it changes, so it’s' : 'these rules couldn’t find what they change, so they’re'} held instead of guessing. The other rules still run.
      <ul className="mb-0 mt-1.5 pl-4.5">
        {shim.review.map((r) => <li key={r.ruleId}><span className="font-mono text-sm">{r.ruleId}</span>: {r.reason}</li>)}
      </ul>
    </Callout>
  );
}

/**
 * A secret: where it is sent, whether a value is saved and its sending
 * approved, and the one action that moves it on. Saving asks Chrome for
 * nothing; Approve is a click of its own, and asks for the service's access
 * first in it, before anything is awaited.
 */
function SecretRow({ shimId, hosts, field, grant, vault, onChanged, go }: {
  shimId: string;
  hosts: string[];
  field: SettingsPageField;
  grant: GrantView | undefined;
  vault: VaultView | null;
  onChanged: () => void;
  go: (route: Route) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const action = useAction();
  // A new approval gives the shim a new world on its pages: one already open runs it again only after a reload.
  const [staleTabs, setStaleTabs] = useState(0);

  if (!vault?.enabled || !grant) {
    return (
      <SettingsRow icon="key" label={field.label} description={vault?.enabled ? 'This key names no service to send it to, so Shim for Chrome can’t send it.' : 'Keys aren’t available in this build of Shim for Chrome.'} />
    );
  }

  const approved = grant.state === 'granted';
  // A key with no value says so with its Set up button, not a word.
  const statusLine: ReactNode = !grant.isSet
    ? null
    : approved ? <StatusText tone="ok">Saved · approved</StatusText>
      : grant.state === 'suspended' ? <StatusText tone="warn">Saved · approval paused</StatusText>
        : <StatusText tone="warn">Saved · not approved</StatusText>;

  /** Asks Chrome for the service's access, inside the click. */
  const askAccess = (): Promise<boolean> => (grant.access ? chrome.permissions.request({ origins: [grant.access] }) : Promise.resolve(false));

  const approve = (): void => {
    const asked = askAccess();
    void action.run(async () => {
      if (!(await asked)) throw new Error(`Chrome didn’t allow access to ${grant.origin}, so sending it isn’t approved.`);
      await act({ type: 'grants.approve', id: shimId, key: field.key, review: grant.review });
    }).then(async (ok) => {
      if (!ok) return;
      const patterns = matchPatternsForHosts(hosts).patterns;
      const open = patterns.length ? await chrome.tabs.query({ url: patterns }).catch(() => []) : [];
      setStaleTabs(open.length);
      onChanged();
    });
  };

  const save = (): void => {
    const secret = value;
    // Saving asks Chrome for nothing: the service's access comes with Approve,
    // a click of its own once the key is saved, so a refused key never leaves
    // access behind. The typed key stays in the field until it is saved.
    void action.run(async () => {
      await act({ type: 'secrets.set', id: shimId, key: field.key, value: secret });
      setValue('');
    }).then((ok) => { if (ok) { setEditing(false); onChanged(); } });
  };

  const control = (() => {
    if (vault.state === 'none') return <Button size="sm" variant="primary" onClick={() => { go({ section: 'vault' }); }}>Set up</Button>;
    if (editing || vault.state === 'corrupt') return null;
    if (!grant.isSet) return vault.state === 'locked' ? null : <Button size="sm" variant="primary" onClick={() => { setEditing(true); }}>Set up</Button>;
    // A saved key can always be cleared, whatever its approval.
    const clear = <Button size="sm" variant="ghost" disabled={action.busy} onClick={() => { void action.run(() => act({ type: 'secrets.clear', id: shimId, key: field.key })).then(onChanged); }}>Clear</Button>;
    if (grant.state !== 'granted') {
      return (
        <div className="flex gap-1.5">
          <Button size="sm" variant="primary" disabled={action.busy} onClick={approve}>{grant.state === 'suspended' ? 'Review and approve' : 'Approve'}</Button>
          {clear}
        </div>
      );
    }
    return (
      <div className="flex gap-1.5">
        <Button size="sm" variant="secondary" onClick={() => { setEditing(true); }}>Replace</Button>
        <Button size="sm" variant="ghost" disabled={action.busy} onClick={() => { void action.run(() => act({ type: 'grants.revoke', id: shimId, key: field.key })).then(onChanged); }}>Revoke</Button>
        {clear}
      </div>
    );
  })();

  return (
    <SettingsRow
      id={`secret-${field.key}`}
      icon="key"
      label={field.label}
      description={field.help || statusLine ? <>{field.help ? `${field.help} ` : ''}{statusLine}</> : undefined}
      control={control}
    >
      {grant.state === 'suspended' && grant.isSet && (
        <div className="text-sm text-text-soft">The shim changed since you approved sending this key. It won’t be sent until you approve again.</div>
      )}
      {vault.state === 'corrupt' && <div className="text-sm text-danger">The vault can’t be read. Reset it under Secrets vault to enter keys again.</div>}
      {vault.state === 'locked' && (editing || !grant.isSet) && (
        <div className="flex flex-col gap-1.5">
          <div className="text-sm text-text-soft">Unlock the secrets vault to {grant.isSet ? 'replace' : 'add'} it.{vault.grants.length ? ' Unlocking also sends these approved keys again:' : ''}</div>
          <UnlockScope grants={vault.grants} />
          <UnlockForm idPrefix={`secret-${field.key}`} onDone={onChanged} />
        </div>
      )}
      {vault.state === 'unlocked' && editing && (
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <Input
            id={`secret-${field.key}-value`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            aria-label={field.label}
            placeholder={grant.isSet ? 'A new value' : 'Paste it here'}
            className="min-w-0 flex-1"
            value={value}
            onChange={(e) => { setValue(e.target.value); }}
          />
          <Button type="submit" variant="primary" size="sm" className="h-8" disabled={!value || action.busy}>Save</Button>
          <Button variant="ghost" size="sm" className="h-8" onClick={() => { setEditing(false); setValue(''); }}>Cancel</Button>
        </form>
      )}
      {staleTabs > 0 && (
        <div id={`secret-${field.key}-reload`} className="text-sm text-highlight-deep">
          Reload this site’s open {staleTabs === 1 ? 'tab' : 'tabs'} to start sending it.
        </div>
      )}
      <div className="rounded-md bg-highlight px-3 py-2.5 text-sm text-text-soft">{sentToText(grant)}</div>
      <ErrorLine error={action.error} />
    </SettingsRow>
  );
}

/** A plain setting: its control saves as it changes; Reset drops the stored value for the default. */
function FieldRow({ shimId, field, onChanged }: { shimId: string; field: SettingsPageField; onChanged: () => void }) {
  const action = useAction();
  const [draft, setDraft] = useState<string>(field.value === null || field.value === undefined ? '' : String(field.value));
  const save = (value: unknown): void => {
    if (value === undefined) return;
    void action.run(() => act({ type: 'settings.set', id: shimId, key: field.key, value })).then((ok) => { if (ok) onChanged(); });
  };
  const id = `field-${field.key}`;
  let control: ReactNode;
  if (field.type === 'boolean') {
    control = <Switch id={id} checked={field.value === true} aria-label={field.label} onCheckedChange={(on) => { save(on); }} />;
  } else if (field.type === 'select') {
    const options = field.options ?? [];
    control = (
      <Select value={typeof field.value === 'string' && options.includes(field.value) ? field.value : undefined} onValueChange={(v) => { save(selectValue(v, false, options)); }}>
        <SelectTrigger id={id} aria-label={field.label} className="w-40"><SelectValue placeholder="Choose…" /></SelectTrigger>
        <SelectContent>{options.map((o) => <SelectItem key={o} value={o}>{o}</SelectItem>)}</SelectContent>
      </Select>
    );
  } else {
    const number = field.type === 'number';
    control = (
      <Input
        id={id}
        type={number ? 'number' : 'text'}
        aria-label={field.label}
        className={number ? 'w-20' : 'w-40'}
        value={draft}
        onChange={(e) => { setDraft(e.target.value); }}
        onBlur={() => {
          const current = field.value === null || field.value === undefined ? '' : String(field.value);
          if (draft === current) return;
          save(number ? (draft.trim() === '' ? undefined : Number(draft)) : draft);
        }}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      />
    );
  }
  return (
    <SettingsRow
      icon={field.type === 'boolean' ? 'check' : 'settings'}
      label={<label htmlFor={id}>{field.label}</label>}
      description={field.help || (!field.isSet && field.required && field.default === undefined ? 'Needs a value' : undefined)}
      control={(
        <div className="flex items-center gap-1.5">
          {/* A stored value can always go: back to the default, or to unset (the shim's own behavior) when there is none. */}
          {field.isSet && (
            <Button id={`${id}-reset`} variant="ghost" size="sm" disabled={action.busy} onClick={() => { void action.run(() => act({ type: 'settings.clear', id: shimId, key: field.key })).then((ok) => { if (ok) { setDraft(field.default === undefined || field.default === null ? '' : String(field.default)); onChanged(); } }); }}>
              {field.default !== undefined ? 'Reset' : 'Clear'}
            </Button>
          )}
          {control}
        </div>
      )}
    >
      <ErrorLine error={action.error} />
    </SettingsRow>
  );
}

function VersionRow({ shimId, row, onRestored }: { shimId: string; row: { version: number; title: string; detail: string; current: boolean }; onRestored: () => void }) {
  const action = useAction();
  return (
    <SettingsRow
      id={`version-${row.version}`}
      icon="history"
      label={row.current ? `${row.title} · current` : row.title}
      description={row.detail}
      control={row.current ? undefined : (
        <Button size="sm" variant="secondary" disabled={action.busy} onClick={() => { void action.run(() => act({ type: 'shims.restore', id: shimId, version: row.version })).then((ok) => { if (ok) onRestored(); }); }}>
          Restore
        </Button>
      )}
    >
      <ErrorLine error={action.error} />
    </SettingsRow>
  );
}
