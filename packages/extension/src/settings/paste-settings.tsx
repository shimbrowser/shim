// Paste settings exported from the Shim browser into this shim: the text is
// read here, each declared key it sets is listed with what it would store,
// and only the ticked rows are saved, through the same messages the fields
// themselves use. A secret is saved to the vault and still waits for Approve.

import { useEffect, useState } from 'react';
import type { VaultView } from '../messages';
import type { SettingsPageField } from '../settings';
import type { GrantView } from '../credential-grants';
import { Button } from '../ui/components/button';
import { Checkbox } from '../ui/components/checkbox';
import { inputVariants } from '../ui/components/input';
import { cn } from '../ui/lib/cn';
import { ErrorLine, SettingsCard } from '../ui/parts';
import { planPaste, type PasteField, type PasteRow } from '../ui/settings-paste';
import { act, useAction } from '../ui/worker';

function secretBlocked(vault: VaultView | null, grant: GrantView | undefined): string | null {
  if (!vault?.enabled) return 'Keys aren’t available in this build';
  if (!grant) return 'This key names no service to send it to';
  if (vault.state === 'none') return 'Set up the secrets vault first';
  if (vault.state === 'locked') return 'Unlock the secrets vault first';
  if (vault.state === 'corrupt') return 'The secrets vault can’t be read';
  return null;
}

export function pasteFields(fields: SettingsPageField[], grants: GrantView[], vault: VaultView | null): PasteField[] {
  return fields.map((f) => {
    if (f.type !== 'secret') return { key: f.key, label: f.label, type: f.type, options: f.options, isSet: f.isSet, blocked: null };
    const grant = grants.find((g) => g.key === f.key);
    return { key: f.key, label: f.label, type: f.type, isSet: grant?.isSet ?? false, blocked: secretBlocked(vault, grant) };
  });
}

function shown(row: PasteRow): string {
  if (row.refused) return row.refused;
  if (row.secret) return 'A key';
  return row.value === '' ? 'Empty' : String(row.value);
}

export function PasteSettings({ shimId, fields, onDone, onCancel }: { shimId: string; fields: PasteField[]; onDone: () => void; onCancel: () => void }) {
  const [text, setText] = useState('');
  const [plan, setPlan] = useState<{ rows: PasteRow[]; skipped: string[] } | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();

  const review = (): void => {
    const next = planPaste(text, fields);
    if (!next.ok) { setProblem(next.error); return; }
    setProblem(null);
    setPlan(next);
    setTicked(new Set(next.rows.filter((r) => !r.refused && !r.replacing).map((r) => r.key)));
  };

  // The fields changed under an open review (a value saved with the field
  // itself, a key saved): plan again against them. A row that now replaces
  // a value, or is refused, leaves the selection.
  const fieldsStamp = JSON.stringify(fields);
  useEffect(() => {
    setPlan((current) => {
      if (!current) return current;
      const next = planPaste(text, JSON.parse(fieldsStamp) as PasteField[]);
      if (!next.ok) return current;
      setTicked((prev) => new Set([...prev].filter((k) => next.rows.some((r) => r.key === k && !r.refused && !r.replacing))));
      return next;
    });
  }, [fieldsStamp, text]);

  // Saved one at a time: when one is refused, the ones saved before it say
  // so and leave the selection, and the rest stay ticked to try again.
  const [saved, setSaved] = useState<Set<string>>(new Set());
  const apply = (): void => {
    if (!plan) return;
    const chosen = plan.rows.filter((r) => ticked.has(r.key) && r.value !== undefined && !saved.has(r.key));
    const done = new Set(saved);
    void action.run(async () => {
      try {
        for (const row of chosen) {
          if (row.secret) await act({ type: 'secrets.set', id: shimId, key: row.key, value: String(row.value) });
          else await act({ type: 'settings.set', id: shimId, key: row.key, value: row.value });
          done.add(row.key);
        }
      } catch (err) {
        const row = chosen.find((r) => !done.has(r.key));
        throw new Error(row ? `${row.label}: ${err instanceof Error ? err.message : String(err)}` : String(err), { cause: err });
      } finally {
        setSaved(done);
        setTicked((prev) => new Set([...prev].filter((k) => !done.has(k))));
      }
    }).then((ok) => { if (ok) onDone(); });
  };

  if (!plan) {
    return (
      <SettingsCard id="paste-settings" className="mb-3 flex flex-col gap-2 p-3">
        <textarea
          id="paste-text"
          aria-label="Settings from the Shim browser"
          placeholder="Paste the settings you exported from the Shim browser"
          spellCheck={false}
          autoFocus
          rows={5}
          className={cn(inputVariants(), 'h-auto resize-y py-2 font-mono text-sm')}
          value={text}
          onChange={(e) => { setText(e.target.value); setProblem(null); }}
        />
        <ErrorLine error={problem} />
        <div className="flex gap-2">
          <Button id="paste-review" size="sm" variant="primary" disabled={!text.trim()} onClick={review}>Review</Button>
          <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
        </div>
      </SettingsCard>
    );
  }

  const count = plan.rows.filter((r) => ticked.has(r.key) && !saved.has(r.key)).length;
  return (
    <SettingsCard id="paste-settings" className="mb-3 flex flex-col gap-2 p-3">
      {plan.rows.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {plan.rows.map((row) => (
            <li key={row.key} data-key={row.key} className="flex items-center gap-2.5 text-md">
              <Checkbox
                aria-label={row.label}
                checked={ticked.has(row.key)}
                disabled={row.refused !== undefined || saved.has(row.key)}
                onCheckedChange={(on) => { setTicked((prev) => { const next = new Set(prev); if (on === true) next.add(row.key); else next.delete(row.key); return next; }); }}
              />
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium">{row.label}</span>
                <span className={cn('ml-2', row.refused ? 'text-danger' : 'text-text-soft', !row.refused && !row.secret && 'font-mono text-sm')}>{shown(row)}</span>
              </span>
              {saved.has(row.key)
                ? <span className="flex-none text-sm text-success">Saved</span>
                : row.replacing && !row.refused && <span className="flex-none text-sm text-highlight-deep">Replaces yours</span>}
            </li>
          ))}
        </ul>
      )}
      {plan.skipped.map((line) => <div key={line} className="text-sm text-text-faint">{line}</div>)}
      <ErrorLine error={action.error} />
      <div className="flex gap-2">
        <Button id="paste-import" size="sm" variant="primary" disabled={count === 0 || action.busy} onClick={apply}>{count ? `Import ${count}` : 'Import'}</Button>
        {saved.size > 0
          ? <Button size="sm" variant="ghost" onClick={onDone}>Close</Button>
          : <Button size="sm" variant="ghost" onClick={() => { setPlan(null); }}>Back</Button>}
      </div>
    </SettingsCard>
  );
}
