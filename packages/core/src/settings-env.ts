// The `.env` text a Shim settings export writes and a paste import reads, in
// every Shim host. Pure, so a harness covers it under bare node. A dedicated
// parser, not a dotenv library: what it accepts is part of the import's safety
// (no `$VAR` expansion, one line per entry, bounded input).
//
// Keys are a field's own `key`, unchanged, so a round trip is lossless. A
// connection's keys derive from its declared name (connectionEnvKey), so an
// import finds them by computing the same keys from what the open artifact
// declares, and a file can't name anything else. The header is for people: it
// carries no identity, because an import maps onto whichever artifact's settings
// are open.

export const ENV_MAX_BYTES = 64 * 1024;
export const ENV_MAX_KEYS = 256;

const KEY_RE = /^[A-Za-z0-9_]+$/;
const HEADER_MAX_CHARS = 200;

export type EnvField =
  | { key: string; state: 'value'; value: string | number | boolean }
  | { key: string; state: 'not-set' | 'secret-withheld' | 'connection-withheld' | 'name-clash' | 'unreadable' };

export interface EnvDocument {
  name: string;
  hosts: string[];
  fields: EnvField[];
}

export type EnvEntryQuote = 'none' | 'double' | 'single';

export interface EnvEntry {
  key: string;
  value: string;
  // How the value was written: an import coerces only unquoted numbers and
  // booleans, so `"50"` stays text.
  quote: EnvEntryQuote;
  line: number;
}

export interface EnvLineError {
  line: number;
  reason: 'bad-line' | 'bad-key' | 'unterminated-quote' | 'trailing-text' | 'duplicate-key';
}

export type EnvParseResult =
  | { ok: true; entries: EnvEntry[]; errors: EnvLineError[] }
  | { ok: false; error: 'too-large' | 'too-many-keys' };

export type ConnectionEnvHalf = 'url' | 'key';

export function connectionEnvKey(name: string, half: ConnectionEnvHalf): string {
  const slug = name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  return `SHIM_CONNECTION_${slug}_${half.toUpperCase()}`;
}

// Keys named more than once. Neither side of a clash can be told from the other
// in a `.env`, so both export and import refuse it rather than guess.
export function clashingEnvKeys(keys: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const clashing = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) clashing.add(key);
    seen.add(key);
  }
  return clashing;
}

// A name or host containing a newline must not be able to start a live line,
// which an import would then read as a setting.
function headerText(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim().slice(0, HEADER_MAX_CHARS);
}

function quoted(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

const WITHHELD_NOTE = {
  'not-set': 'not set',
  'secret-withheld': 'secret, not included',
  'connection-withheld': 'connection, not included',
  'name-clash': 'name used twice, not included',
  unreadable: "couldn't be read",
} as const;

function fieldLine(field: EnvField): string {
  if (!KEY_RE.test(field.key)) throw new Error(`settings env: invalid key ${JSON.stringify(field.key)}`);
  if (field.state !== 'value') return `# ${field.key} (${WITHHELD_NOTE[field.state]})`;
  const { value } = field;
  return `${field.key}=${typeof value === 'string' ? quoted(value) : String(value)}`;
}

export function serializeSettingsEnv(doc: EnvDocument): string {
  const lines = [`# Shim settings: ${headerText(doc.name)}`];
  const hosts = doc.hosts.map(headerText).filter(Boolean);
  if (hosts.length) lines.push(`# Hosts: ${headerText(hosts.join(', '))}`);
  for (const field of doc.fields) lines.push(fieldLine(field));
  return `${lines.join('\n')}\n`;
}

const UNESCAPES: Record<string, string> = { '\\': '\\', '"': '"', n: '\n', r: '\r', t: '\t' };

// Reads the double-quoted value opening at `start`. An unknown escape keeps its
// backslash, so a hand-typed `"C:\Users"` survives. Returns the index after the
// closing quote, or null when it never closes.
function readDoubleQuoted(text: string, start: number): { value: string; end: number } | null {
  let value = '';
  for (let i = start + 1; i < text.length; i++) {
    const ch = text.charAt(i);
    if (ch === '"') return { value, end: i + 1 };
    if (ch !== '\\') {
      value += ch;
      continue;
    }
    if (i + 1 >= text.length) return null;
    const next = text.charAt(i + 1);
    value += UNESCAPES[next] ?? `\\${next}`;
    i++;
  }
  return null;
}

function readValue(raw: string): { value: string; quote: EnvEntryQuote } | { error: EnvLineError['reason'] } {
  const text = raw.trimStart();
  const opener = text.charAt(0);
  if (opener !== '"' && opener !== "'") {
    // ` #` opens a comment; a `#` inside a bare word doesn't.
    const comment = text.search(/(^|\s)#/);
    return { value: (comment < 0 ? text : text.slice(0, comment)).trim(), quote: 'none' };
  }
  let read: { value: string; end: number } | null;
  if (opener === '"') {
    read = readDoubleQuoted(text, 0);
  } else {
    const close = text.indexOf("'", 1);
    read = close < 0 ? null : { value: text.slice(1, close), end: close + 1 };
  }
  if (!read) return { error: 'unterminated-quote' };
  const rest = text.slice(read.end).trim();
  if (rest && !rest.startsWith('#')) return { error: 'trailing-text' };
  return { value: read.value, quote: opener === '"' ? 'double' : 'single' };
}

// Never throws on input. A line it can't read is reported and skipped, so the
// import's preview can show it; only the size caps refuse the whole text.
export function parseSettingsEnv(input: string): EnvParseResult {
  if (new TextEncoder().encode(input).length > ENV_MAX_BYTES) return { ok: false, error: 'too-large' };
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const entries: EnvEntry[] = [];
  const errors: EnvLineError[] = [];
  const seen = new Set<string>();
  const lines = text.split(/\r\n|\r|\n/);
  for (const [index, rawLine] of lines.entries()) {
    const line = index + 1;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const body = trimmed.replace(/^export\s+/, '');
    const eq = body.indexOf('=');
    if (eq < 0) {
      errors.push({ line, reason: 'bad-line' });
      continue;
    }
    const key = body.slice(0, eq).trim();
    if (!KEY_RE.test(key)) {
      errors.push({ line, reason: 'bad-key' });
      continue;
    }
    const read = readValue(body.slice(eq + 1));
    if ('error' in read) {
      errors.push({ line, reason: read.error });
      continue;
    }
    if (seen.has(key)) {
      errors.push({ line, reason: 'duplicate-key' });
      continue;
    }
    if (entries.length >= ENV_MAX_KEYS) return { ok: false, error: 'too-many-keys' };
    seen.add(key);
    entries.push({ key, value: read.value, quote: read.quote, line });
  }
  return { ok: true, entries, errors };
}

export type EnvValueRefusal = 'not-a-number' | 'not-a-boolean' | 'not-an-option' | 'empty';

const NUMBER_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/**
 * What a field's declared type makes of one entry's text, or why it can't.
 * Only unquoted text coerces, so `"50"` is a string and a number field
 * refuses it. A secret is kept as text, refused only when blank.
 */
export function coerceEnvValue(
  entry: Pick<EnvEntry, 'value' | 'quote'>,
  field: { type: 'text' | 'secret' | 'number' | 'boolean' | 'select'; options?: readonly string[] | undefined },
): { value: string | number | boolean } | { refused: EnvValueRefusal } {
  const { value, quote } = entry;
  switch (field.type) {
    case 'number': {
      const parsed = quote === 'none' && NUMBER_RE.test(value) ? Number(value) : NaN;
      return Number.isFinite(parsed) ? { value: parsed } : { refused: 'not-a-number' };
    }
    case 'boolean':
      if (quote === 'none' && (value === 'true' || value === 'false')) return { value: value === 'true' };
      return { refused: 'not-a-boolean' };
    case 'select':
      return field.options?.includes(value) ? { value } : { refused: 'not-an-option' };
    case 'secret':
      return value.trim() ? { value } : { refused: 'empty' };
    default:
      return { value };
  }
}
