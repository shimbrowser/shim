// Settings pasted from the Shim browser's settings export: the `.env` text,
// read by core's parser and mapped onto the open shim's declared fields. Pure,
// so a harness pins it. The text carries no identity: a key counts only when
// this shim declares it. A value replacing one already set starts unticked, so
// a pasted text can't quietly swap your key for someone else's.

import { coerceEnvValue, parseSettingsEnv, type EnvValueRefusal } from '@shimbrowser/core/settings-env';

export interface PasteField {
  key: string;
  label: string;
  type: 'text' | 'secret' | 'number' | 'boolean' | 'select';
  options?: readonly string[] | undefined;
  isSet: boolean;
  /** Why a value for it can't be stored here now (a secret with the vault locked), else null. */
  blocked: string | null;
}

export interface PasteRow {
  key: string;
  label: string;
  secret: boolean;
  replacing: boolean;
  /** What would be stored; absent when the row is refused. */
  value?: string | number | boolean;
  refused?: string;
}

export type PastePlan =
  | { ok: true; rows: PasteRow[]; skipped: string[] }
  | { ok: false; error: string };

const REFUSAL: Record<EnvValueRefusal, string> = {
  'not-a-number': 'Not a number',
  'not-a-boolean': 'Not true or false',
  'not-an-option': 'Not one of its choices',
  empty: 'Empty',
};

const CONNECTION_KEY = /^SHIM_CONNECTION_(.+)_(URL|KEY)$/;

export function planPaste(text: string, fields: readonly PasteField[]): PastePlan {
  if (!text.trim()) return { ok: false, error: 'Paste the settings first.' };
  const parsed = parseSettingsEnv(text);
  if (!parsed.ok) return { ok: false, error: parsed.error === 'too-large' ? 'That’s too much text to be a shim’s settings.' : 'That has too many settings to be one shim’s.' };
  const declared = new Map(fields.map((f) => [f.key, f]));
  const rows: PasteRow[] = [];
  const unknown: string[] = [];
  const connections = new Set<string>();
  for (const entry of parsed.entries) {
    // A database connection's key is never a setting here, whatever a shim names its fields.
    const connection = CONNECTION_KEY.exec(entry.key);
    if (connection?.[1]) { connections.add(connection[1].toLowerCase().replace(/_/g, ' ')); continue; }
    const field = declared.get(entry.key);
    if (!field) { unknown.push(entry.key); continue; }
    const base = { key: field.key, label: field.label, secret: field.type === 'secret', replacing: field.isSet };
    if (field.blocked) { rows.push({ ...base, refused: field.blocked }); continue; }
    const result = coerceEnvValue(entry, field);
    rows.push('value' in result ? { ...base, value: result.value } : { ...base, refused: REFUSAL[result.refused] });
  }
  const skipped: string[] = [];
  if (connections.size) skipped.push(`Database connections (${[...connections].join(', ')}) don’t work in Shim for Chrome.`);
  if (unknown.length) skipped.push(`Not settings of this shim: ${unknown.join(', ')}.`);
  if (parsed.errors.length) skipped.push(`Couldn’t read line${parsed.errors.length === 1 ? '' : 's'} ${parsed.errors.map((e) => e.line).join(', ')}.`);
  if (!rows.length && !skipped.length) return { ok: false, error: 'No settings found in that text.' };
  return { ok: true, rows, skipped };
}
