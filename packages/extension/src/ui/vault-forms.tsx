// The vault's forms, shared by the settings page and the popup (the only pages
// the worker answers vault messages to). A passphrase is read from its field
// when the person acts, sent once, and the field cleared.

import { useState, type FormEvent } from 'react';
import type { VaultView } from '../messages';
import { passphraseProblem, suggestPassphrase } from '../vault-crypto';
import { Button } from './components/button';
import { Input } from './components/input';
import { Icon } from './icons';
import { ErrorLine } from './parts';
import { act, useAction } from './worker';

function PassField({ id, label, value, onChange, autoComplete, autoFocus }: { id: string; label: string; value: string; onChange: (v: string) => void; autoComplete: 'current-password' | 'new-password'; autoFocus?: boolean }) {
  return (
    <Input
      id={id}
      type="password"
      aria-label={label}
      placeholder={label}
      autoComplete={autoComplete}
      spellCheck={false}
      autoFocus={autoFocus}
      className="min-w-0 flex-1"
      value={value}
      onChange={(e) => { onChange(e.target.value); }}
    />
  );
}

/**
 * What unlocking lets go out: unlocking is for the whole vault, so every
 * approved key is named by its shim and the host it goes to, not only the
 * one being entered here. Scrolls past a few.
 */
export function UnlockScope({ grants, id }: { grants: VaultView['grants']; id?: string }) {
  if (!grants.length) return null;
  return (
    <ul id={id} className="m-0 flex max-h-24 list-none flex-col gap-0.5 overflow-y-auto p-0 text-sm" aria-label="Unlocking sends these keys">
      {grants.map((g) => (
        <li key={`${g.shimId}:${g.key}`} className="flex min-w-0 gap-2">
          <span className="min-w-0 flex-1 truncate text-text">{g.shimName}</span>
          <span className="max-w-1/2 flex-none truncate text-text-faint" title={g.description}>{g.host}</span>
        </li>
      ))}
    </ul>
  );
}

/** Unlock: one field and its button, on one line. */
export function UnlockForm({ onDone, autoFocus, idPrefix = 'vault' }: { onDone: () => void; autoFocus?: boolean; idPrefix?: string }) {
  const [pass, setPass] = useState('');
  const action = useAction();
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    const passphrase = pass;
    setPass('');
    void action.run(() => act({ type: 'vault.unlock', passphrase })).then((ok) => { if (ok) onDone(); });
  };
  return (
    <form className="flex flex-col gap-1.5" onSubmit={submit}>
      <div className="flex gap-2">
        <PassField id={`${idPrefix}-unlock-pass`} label="Passphrase" value={pass} onChange={setPass} autoComplete="current-password" autoFocus={autoFocus} />
        <Button id={`${idPrefix}-unlock`} type="submit" variant="primary" disabled={action.busy || !pass}>Unlock</Button>
      </div>
      <ErrorLine error={action.error} />
    </form>
  );
}

/** Setup: a passphrase typed twice, with a suggestion to start from. */
export function SetupForm({ onDone }: { onDone: () => void }) {
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const [suggested, setSuggested] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const action = useAction();
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    void action.run(async () => {
      if (first !== second) throw new Error('The two passphrases differ.');
      const problem = passphraseProblem(first);
      if (problem) throw new Error(problem);
      const passphrase = first;
      setFirst(''); setSecond(''); setSuggested(null);
      await act({ type: 'vault.setup', passphrase });
    }).then((ok) => { if (ok) onDone(); });
  };
  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <div className="flex gap-2">
        <PassField id="vault-new-pass" label="Passphrase" value={first} onChange={setFirst} autoComplete="new-password" />
        <PassField id="vault-new-pass-again" label="Type it again" value={second} onChange={setSecond} autoComplete="new-password" />
      </div>
      {suggested && (
        <div className="flex items-center gap-3 rounded-md bg-surface-sunken py-1.5 pl-3 pr-1.5 text-sm">
          <span className="min-w-0 flex-1">
            <span id="vault-suggested" className="font-mono">{suggested}</span>
            <span className="text-text-soft"> · Keep it in your password manager or write it down.</span>
          </span>
          <Button id="vault-suggested-copy" size="sm" variant="secondary" onClick={() => { void navigator.clipboard.writeText(suggested).then(() => { setCopied(true); }); }}>
            <Icon name={copied ? 'check' : 'copy'} size={14} />{copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
      )}
      <div className="flex gap-2">
        <Button id="vault-create" type="submit" variant="primary" disabled={action.busy || !first || !second}>Create vault</Button>
        <Button variant="ghost" onClick={() => { const p = suggestPassphrase(); setFirst(p); setSecond(p); setSuggested(p); setCopied(false); }}>
          <Icon name="sparkles" size={14} />Suggest one
        </Button>
      </div>
      <ErrorLine error={action.error} />
    </form>
  );
}

/** Reset: a new passphrase typed twice and the word "reset". Deletes every secret and approval. */
export function ResetForm({ onDone }: { onDone: () => void }) {
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [confirm, setConfirm] = useState('');
  const action = useAction();
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    void action.run(async () => {
      if (confirm.trim() !== 'reset') throw new Error('Type reset to confirm.');
      if (next !== again) throw new Error('The two passphrases differ.');
      const passphrase = next;
      setNext(''); setAgain(''); setConfirm('');
      await act({ type: 'vault.reset', passphrase, confirm: 'reset' });
    }).then((ok) => { if (ok) onDone(); });
  };
  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <div className="flex gap-2">
        <PassField id="vault-reset-pass" label="New passphrase" value={next} onChange={setNext} autoComplete="new-password" />
        <PassField id="vault-reset-pass-again" label="Type it again" value={again} onChange={setAgain} autoComplete="new-password" />
        <Input id="vault-reset-confirm" aria-label="Type reset to confirm" placeholder="Type reset to confirm" className="min-w-0 flex-1" value={confirm} onChange={(e) => { setConfirm(e.target.value); }} />
      </div>
      <div><Button id="vault-reset" type="submit" variant="danger" disabled={action.busy}>Reset vault</Button></div>
      <ErrorLine error={action.error} />
    </form>
  );
}

/** Change the passphrase: the current one, then the new one twice. */
export function ChangePassphraseForm({ onDone }: { onDone: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const action = useAction();
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    void action.run(async () => {
      if (next !== again) throw new Error('The two new passphrases differ.');
      const msg = { type: 'vault.changePassphrase' as const, current, next };
      setCurrent(''); setNext(''); setAgain('');
      await act(msg);
    }).then((ok) => { if (ok) onDone(); });
  };
  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <div className="flex gap-2">
        <PassField id="vault-change-current" label="Current passphrase" value={current} onChange={setCurrent} autoComplete="current-password" />
        <PassField id="vault-change-next" label="New passphrase" value={next} onChange={setNext} autoComplete="new-password" />
        <PassField id="vault-change-again" label="Type it again" value={again} onChange={setAgain} autoComplete="new-password" />
      </div>
      <div><Button type="submit" variant="primary" size="sm" disabled={action.busy}>Change passphrase</Button></div>
      <ErrorLine error={action.error} />
    </form>
  );
}

/** Rotate the data key: the passphrase, then every secret is encrypted again. */
export function RotateForm({ onDone }: { onDone: () => void }) {
  const [pass, setPass] = useState('');
  const action = useAction();
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    const passphrase = pass;
    setPass('');
    void action.run(() => act({ type: 'vault.rotateKey', passphrase })).then((ok) => { if (ok) onDone(); });
  };
  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <div className="flex gap-2">
        <PassField id="vault-rotate-pass" label="Passphrase" value={pass} onChange={setPass} autoComplete="current-password" />
        <Button type="submit" variant="primary" size="sm" disabled={action.busy || !pass}>Rotate key</Button>
      </div>
      <ErrorLine error={action.error} />
    </form>
  );
}
