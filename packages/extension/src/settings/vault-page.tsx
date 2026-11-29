// Secrets vault: set it up, unlock it, see what it lets shims send, lock it,
// choose when it locks, and the rare operations (change the passphrase,
// rotate the key, reset). Every value the vault holds stays in the worker;
// this page sees names and destinations only.

import { useState, type ReactNode } from 'react';
import type { VaultView } from '../messages';
import { LOCK_AFTER_CHOICES, LOCK_ON_QUIT } from '../vault-keeper';
import { Button } from '../ui/components/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/components/select';
import { Icon } from '../ui/icons';
import { lockAfterLabel } from '../ui/model';
import { Callout, ErrorLine, SettingsBlock, SettingsCard, SettingsRow } from '../ui/parts';
import { ChangePassphraseForm, ResetForm, RotateForm, SetupForm, UnlockForm } from '../ui/vault-forms';
import { act, useAction } from '../ui/worker';
import { SectionHeading } from './shell';

function untilText(ms: number | null): string {
  return ms === null ? '' : new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

export function VaultPage({ view, reload }: { view: VaultView; reload: () => void }) {
  const [settingUp, setSettingUp] = useState(false);
  const [resetting, setResetting] = useState(false);
  const lock = useAction();

  if (!view.enabled) {
    return (
      <>
        <SectionHeading icon="lock" title="Secrets vault" />
        <div className="px-1 text-md text-text-soft">Keys aren’t available in this build of Shim for Chrome.</div>
      </>
    );
  }

  if (view.state === 'none') {
    return (
      <>
        <SectionHeading icon="lock" title="Secrets vault" />
        {!settingUp ? (
          <div id="vault-none" className="flex flex-col items-center gap-2 rounded-lg border border-border bg-surface-raised px-10 py-12 text-center">
            <span className="grid size-12 place-items-center rounded-full bg-surface-sunken text-text-soft"><Icon name="lock" size={22} /></span>
            <div className="mt-1 text-lg font-semibold">Keep your API keys in one place</div>
            <div className="max-w-110 text-md text-text-soft">Some shims need an API key to work. The vault stores your keys on this device, locked with a passphrase you choose, and adds each one to that service’s requests for you.</div>
            <Button id="vault-setup-start" variant="primary" className="mt-2" onClick={() => { setSettingUp(true); }}>Set up the vault</Button>
          </div>
        ) : (
          <SettingsBlock title="Choose a passphrase" icon="key">
            <SettingsCard className="flex flex-col gap-3 p-4">
              <div className="text-md text-text-soft">It encrypts your API keys on this device. Shim for Chrome asks for this passphrase when a shim needs one of your keys. If you forget it, you can reset the vault and enter your keys again.</div>
              <SetupForm onDone={reload} />
            </SettingsCard>
          </SettingsBlock>
        )}
      </>
    );
  }

  if (view.state === 'corrupt') {
    return (
      <>
        <SectionHeading icon="lock" title="Secrets vault" />
        <Callout tone="danger" icon="warning" title="The vault can’t be read" className="mb-6">
          Its saved data may be damaged. Reset it to start over: every API key will need entering again, and every approval giving again.
        </Callout>
        <SettingsBlock title="Reset the vault" icon="reload">
          <SettingsCard className="p-4"><ResetForm onDone={reload} /></SettingsCard>
        </SettingsBlock>
      </>
    );
  }

  const grants = (
    <SettingsBlock title="Approved secrets" icon="key">
      {view.grants.length === 0
        ? <div className="px-1 text-md text-text-faint">No shim is approved to send a key yet.</div>
        : (
          <SettingsCard>
            {view.grants.map((g) => <GrantRow key={`${g.shimId}:${g.key}`} grant={g} locked={view.state !== 'unlocked'} onChanged={reload} />)}
          </SettingsCard>
        )}
    </SettingsBlock>
  );

  if (view.state === 'locked') {
    return (
      <>
        <SectionHeading icon="lock" title="Secrets vault" />
        <div className="mb-6 rounded-md bg-highlight-soft px-3.5 py-3">
          <div className="text-md font-semibold text-highlight-deep">Unlock the vault</div>
          <div className="mb-2.5 mt-0.5 text-sm text-text">
            {view.grants.length
              ? `Your API keys are locked. ${namesOf(view)} can’t reach ${view.grants.length === 1 ? 'its service' : 'their services'} until you unlock it.`
              : 'Your API keys are locked.'}
          </div>
          <UnlockForm onDone={reload} autoFocus />
          {!resetting
            ? <button type="button" className="mt-2 cursor-pointer border-0 bg-transparent p-0 font-ui text-sm text-text-soft focus-ring" onClick={() => { setResetting(true); }}>Forgot it? <span className="underline">Reset the vault</span></button>
            : <div className="mt-3"><ResetForm onDone={reload} /></div>}
        </div>
        {grants}
      </>
    );
  }

  return (
    <>
      <SectionHeading
        icon="lock"
        title="Secrets vault"
        actions={<Button id="vault-lock" variant="secondary" size="sm" disabled={lock.busy} onClick={() => { void lock.run(() => act({ type: 'vault.lock' })).then(reload); }}><Icon name="lock" size={14} />Lock now</Button>}
      />
      <div className="mb-6 rounded-md border border-border bg-surface-raised px-3.5 py-3">
        <div className="flex items-center gap-2 text-md font-semibold"><span className="size-2 rounded-full bg-success" aria-hidden="true" />{view.expiresAt === null ? 'Unlocked until Chrome quits' : `Unlocked until ${untilText(view.expiresAt)}`}</div>
        <div className="mt-0.5 text-sm text-text-soft">{view.lockAfterMs === LOCK_ON_QUIT
          ? 'Shims can send the secrets you approved. It locks when Chrome quits, or when you lock it.'
          : `Shims can send the secrets you approved. It locks after ${lockAfterLabel(view.lockAfterMs)} unused, after 12 hours at most, and whenever Chrome restarts.`}</div>
        <ErrorLine error={lock.error} />
      </div>
      {grants}
      <SettingsBlock title="Locking" icon="lock">
        <SettingsCard><LockAfterRow view={view} onChanged={reload} /></SettingsCard>
      </SettingsBlock>
      <SettingsBlock title="Advanced" icon="settings">
        <SettingsCard>
          <Expandable icon="key" label="Change passphrase" button="Change…">{(close) => <ChangePassphraseForm onDone={() => { close(); reload(); }} />}</Expandable>
          <Expandable icon="reload" label="Rotate encryption key" description="After a suspected exposure. Every secret is re-encrypted." button="Rotate…">{(close) => <RotateForm onDone={() => { close(); reload(); }} />}</Expandable>
          <Expandable icon="trash" label="Reset vault" description="Deletes every secret and approval." button="Reset…">{() => <ResetForm onDone={reload} />}</Expandable>
        </SettingsCard>
      </SettingsBlock>
    </>
  );
}

function namesOf(view: VaultView): string {
  const names = [...new Set(view.grants.map((g) => g.shimName))];
  if (names.length <= 1) return names[0] ?? 'Your shims';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function GrantRow({ grant, locked, onChanged }: { grant: VaultView['grants'][number]; locked: boolean; onChanged: () => void }) {
  const action = useAction();
  return (
    <SettingsRow
      icon="key"
      label={grant.label}
      description={`${grant.shimName} → ${grant.description}`}
      control={locked ? undefined : (
        <Button variant="ghost" size="sm" disabled={action.busy} onClick={() => {
          void action.run(() => act({ type: 'grants.revoke', id: grant.shimId, key: grant.key })).then(onChanged);
        }}>
          Revoke
        </Button>
      )}
    >
      <ErrorLine error={action.error} />
    </SettingsRow>
  );
}

function LockAfterRow({ view, onChanged }: { view: VaultView; onChanged: () => void }) {
  const action = useAction();
  return (
    <SettingsRow
      icon="lock"
      label="Lock after"
      description="When the vault goes unused this long."
      control={(
        <Select value={String(view.lockAfterMs)} onValueChange={(v) => { void action.run(() => act({ type: 'vault.setLockAfter', ms: Number(v) })).then(onChanged); }}>
          <SelectTrigger id="vault-lock-after" aria-label="Lock after" className="w-52"><SelectValue /></SelectTrigger>
          <SelectContent>{LOCK_AFTER_CHOICES.map((ms) => <SelectItem key={ms} value={String(ms)}>{lockAfterLabel(ms)}</SelectItem>)}</SelectContent>
        </Select>
      )}
    >
      <ErrorLine error={action.error} />
    </SettingsRow>
  );
}

function Expandable({ icon, label, description, button, children }: { icon: 'key' | 'reload' | 'trash'; label: string; description?: string; button: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <SettingsRow
      icon={icon}
      label={label}
      description={description}
      control={<Button variant="secondary" size="sm" onClick={() => { setOpen(!open); }}>{open ? 'Cancel' : button}</Button>}
    >
      {open && children(() => { setOpen(false); })}
    </SettingsRow>
  );
}
