// A shim's declared data shape (`spec.data`): the contract between the rows a
// shim stores and anything else that reads them (a composition granted that
// shim's data). Pure: no storage, no host.
//
//   spec.data = {
//     version: 2,
//     saved: { fields: { url: { type: 'string' }, note: { type: 'string', optional: true } } },
//     migrate: { saved: { rename: { link: 'url' }, defaults: { note: '' }, drop: ['old'] } },
//   }
//
// Every key but `version` and `migrate` names a collection. A stored row belongs
// to a collection when its key is `<collection>/<id>`; its value is a record that
// fits the collection's fields exactly (no undeclared field, every required field
// present with its type). A row that does not fit is legacy: the shim that wrote
// it still reads it, but nothing else is shown it.
//
// A shape changes only by raising `version`. The new shape must either stay
// readable by existing readers (only optional fields and collections added) or
// carry a `migrate` entry for each collection it breaks, which rewrites the stored
// rows; rows that cannot be made to fit refuse the change. `checkShapeChange` is
// the one rule every writer of the shape (commit, import, promotion, restore) asks.

import { isRecord } from './is-record';

export type DataFieldType = 'string' | 'number' | 'boolean' | 'list' | 'object';

export interface DataField {
  type: DataFieldType;
  optional: boolean;
}

export interface DataCollection {
  fields: Record<string, DataField>;
}

export interface DataMigration {
  rename?: Record<string, string>;
  defaults?: Record<string, unknown>;
  drop?: string[];
}

export interface ShimDataShape {
  version: number;
  collections: Record<string, DataCollection>;
  migrate: Record<string, DataMigration>;
}

const FIELD_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'boolean', 'list', 'object']);
const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const RESERVED = new Set(['version', 'migrate']);
export const MAX_DATA_COLLECTIONS = 12;
export const MAX_DATA_FIELDS = 40;
export const MAX_ROW_ID_CHARS = 200;


function hasOwn(o: object, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k);
}

/** The reasons a `spec.data` value is not a usable declaration; [] for none or a valid one. */
export function shimDataProblems(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!isRecord(raw)) return ['"data" must be an object { version, <collection>: { fields } }'];
  const out: string[] = [];
  const version = raw.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) out.push('data.version must be a whole number, 1 or more');
  const names = Object.keys(raw).filter((k) => !RESERVED.has(k));
  if (names.length === 0) out.push('data declares no collection: add a name with { fields: { ... } }');
  if (names.length > MAX_DATA_COLLECTIONS) out.push(`data declares more than ${MAX_DATA_COLLECTIONS} collections`);
  for (const name of names) {
    if (!NAME_RE.test(name)) { out.push(`data collection "${name}" must start with a letter and use letters, digits, - or _ (at most 40 characters)`); continue; }
    const col = raw[name];
    if (!isRecord(col) || !isRecord(col.fields)) { out.push(`data.${name} must be { fields: { <field>: { type, optional? } } }`); continue; }
    const extra = Object.keys(col).filter((k) => k !== 'fields');
    if (extra.length) out.push(`data.${name} has unknown key "${extra[0]}"; only "fields" is read`);
    const fields = Object.entries(col.fields);
    if (fields.length === 0) out.push(`data.${name} declares no fields`);
    if (fields.length > MAX_DATA_FIELDS) out.push(`data.${name} declares more than ${MAX_DATA_FIELDS} fields`);
    for (const [fname, f] of fields) {
      if (!NAME_RE.test(fname)) { out.push(`data.${name} field "${fname}" must start with a letter and use letters, digits, - or _`); continue; }
      if (!isRecord(f) || typeof f.type !== 'string' || !FIELD_TYPES.has(f.type)) {
        out.push(`data.${name}.${fname} needs a type: ${[...FIELD_TYPES].join(' | ')}`);
        continue;
      }
      if (f.optional !== undefined && typeof f.optional !== 'boolean') out.push(`data.${name}.${fname}.optional must be true or false`);
      const bad = Object.keys(f).filter((k) => k !== 'type' && k !== 'optional');
      if (bad.length) out.push(`data.${name}.${fname} has unknown key "${bad[0]}"; only type and optional are read`);
    }
  }
  if (raw.migrate !== undefined) {
    if (!isRecord(raw.migrate)) out.push('data.migrate must be an object keyed by collection');
    else {
      for (const [name, m] of Object.entries(raw.migrate)) {
        if (!names.includes(name)) { out.push(`data.migrate.${name} names a collection that is not declared`); continue; }
        if (!isRecord(m)) { out.push(`data.migrate.${name} must be { rename?, defaults?, drop? }`); continue; }
        if (m.rename !== undefined && !(isRecord(m.rename) && Object.values(m.rename).every((v) => typeof v === 'string'))) out.push(`data.migrate.${name}.rename must map old field names to new ones`);
        if (isRecord(m.rename)) {
          for (const [from, to] of Object.entries(m.rename)) {
            if (from === to) out.push(`data.migrate.${name}.rename maps "${from}" to itself, which would erase its saved values; remove that entry, since a field that keeps its name needs no rename`);
          }
        }
        if (m.defaults !== undefined && !isRecord(m.defaults)) out.push(`data.migrate.${name}.defaults must map field names to values`);
        if (m.drop !== undefined && !(Array.isArray(m.drop) && m.drop.every((v) => typeof v === 'string'))) out.push(`data.migrate.${name}.drop must be a list of field names`);
        const bad = Object.keys(m).filter((k) => k !== 'rename' && k !== 'defaults' && k !== 'drop');
        if (bad.length) out.push(`data.migrate.${name} has unknown key "${bad[0]}"`);
      }
    }
  }
  return out;
}

/** The parsed declaration, or the problems with it. An absent declaration is `{ ok: true, shape: null }`. */
export function parseShimData(raw: unknown): { ok: true; shape: ShimDataShape | null } | { ok: false; problems: string[] } {
  if (raw === undefined || raw === null) return { ok: true, shape: null };
  const problems = shimDataProblems(raw);
  if (problems.length || !isRecord(raw)) return { ok: false, problems: problems.length ? problems : ['"data" must be an object'] };
  const collections: Record<string, DataCollection> = {};
  for (const name of Object.keys(raw)) {
    if (RESERVED.has(name)) continue;
    const col = raw[name];
    if (!isRecord(col) || !isRecord(col.fields)) continue;
    const fields: Record<string, DataField> = {};
    for (const [fname, f] of Object.entries(col.fields)) {
      if (!isRecord(f)) continue;
      fields[fname] = { type: f.type as DataFieldType, optional: f.optional === true };
    }
    collections[name] = { fields };
  }
  const migrate: Record<string, DataMigration> = {};
  if (isRecord(raw.migrate)) {
    for (const [name, m] of Object.entries(raw.migrate)) if (isRecord(m)) migrate[name] = m as DataMigration;
  }
  return { ok: true, shape: { version: raw.version as number, collections, migrate } };
}

/** The `<collection>/<id>` a row key names, or null for a key outside any collection. */
export function splitRowKey(key: string): { collection: string; id: string } | null {
  const i = key.indexOf('/');
  if (i <= 0 || i === key.length - 1) return null;
  return { collection: key.slice(0, i), id: key.slice(i + 1) };
}

export function rowKey(collection: string, id: string): string {
  return `${collection}/${id}`;
}

function typeOf(v: unknown): DataFieldType | 'null' | 'other' {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return 'string';
  if (typeof v === 'number' && Number.isFinite(v)) return 'number';
  if (typeof v === 'boolean') return 'boolean';
  if (Array.isArray(v)) return 'list';
  if (isRecord(v)) return 'object';
  return 'other';
}

/** Why a value does not fit a collection, written for whoever has to fix the write; [] when it fits. */
export function rowProblems(shape: ShimDataShape, collection: string, value: unknown): string[] {
  const col = hasOwn(shape.collections, collection) ? shape.collections[collection] : undefined;
  if (!col) return [`"${collection}" is not a declared collection (declared: ${Object.keys(shape.collections).join(', ') || 'none'})`];
  if (!isRecord(value)) return [`a "${collection}" row must be an object, got ${typeOf(value)}`];
  const out: string[] = [];
  for (const [fname, f] of Object.entries(col.fields)) {
    const present = hasOwn(value, fname) && value[fname] !== undefined && value[fname] !== null;
    if (!present) {
      if (!f.optional) out.push(`"${collection}" row is missing required field "${fname}" (${f.type})`);
      continue;
    }
    const t = typeOf(value[fname]);
    if (t !== f.type) out.push(`"${collection}" field "${fname}" must be ${f.type}, got ${t}`);
  }
  for (const k of Object.keys(value)) {
    if (!hasOwn(col.fields, k)) out.push(`"${collection}" row has field "${k}" that data.${collection}.fields does not declare; declare it (optional) and raise data.version, or drop it`);
  }
  return out;
}

export type RowCheck = { ok: true; collection: string } | { ok: false; reason: string };

/** A write of `value` under `key`: refused with a reason unless the key names a declared collection and the value fits. */
export function checkRowWrite(shape: ShimDataShape, key: string, value: unknown): RowCheck {
  const parts = splitRowKey(key);
  if (!parts) return { ok: false, reason: `key "${key}" must be "<collection>/<id>" (collections: ${Object.keys(shape.collections).join(', ')})` };
  if (parts.id.length > MAX_ROW_ID_CHARS) return { ok: false, reason: `the id in key "${key}" is longer than ${MAX_ROW_ID_CHARS} characters` };
  // The shape is checked against what is stored: the value as JSON encodes it (a Date becomes a string).
  let stored: unknown;
  try { stored = JSON.parse(JSON.stringify(value) ?? 'null'); } catch { return { ok: false, reason: 'the value cannot be saved as JSON' }; }
  const problems = rowProblems(shape, parts.collection, stored);
  return problems.length ? { ok: false, reason: problems.slice(0, 4).join('; ') } : { ok: true, collection: parts.collection };
}

/** Whether a stored row is exposed through the shape: its key names a collection and its value fits. */
export function rowIsExposed(shape: ShimDataShape, key: string, value: unknown): boolean {
  return checkRowWrite(shape, key, value).ok;
}

/** Whether a stored key falls in a declared collection (a row there that does not fit is legacy; one outside is not data). */
export function keyInDeclaredCollection(shape: ShimDataShape, key: string): boolean {
  const parts = splitRowKey(key);
  return parts !== null && hasOwn(shape.collections, parts.collection);
}

// --- changing the shape --------------------------------------------------

function fieldBreaks(prev: DataField | undefined, next: DataField | undefined): string | null {
  if (!prev) return next && !next.optional ? 'adds a required field' : null;
  if (!next) return 'removes a field';
  if (prev.type !== next.type) return `changes type ${prev.type} to ${next.type}`;
  if (prev.optional !== next.optional) return next.optional ? 'makes a required field optional' : 'makes an optional field required';
  return null;
}

/** The ways `next` is not readable by a reader of `prev`, per collection; empty when only optional fields or collections were added. */
export function breakingChanges(prev: ShimDataShape, next: ShimDataShape): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [cname, pcol] of Object.entries(prev.collections)) {
    const ncol = hasOwn(next.collections, cname) ? next.collections[cname] : undefined;
    if (!ncol) { out[cname] = ['removes the collection']; continue; }
    const names = new Set([...Object.keys(pcol.fields), ...Object.keys(ncol.fields)]);
    for (const f of names) {
      const why = fieldBreaks(hasOwn(pcol.fields, f) ? pcol.fields[f] : undefined, hasOwn(ncol.fields, f) ? ncol.fields[f] : undefined);
      if (why) (out[cname] ??= []).push(`field "${f}": ${why}`);
    }
  }
  return out;
}

function sameShape(a: ShimDataShape, b: ShimDataShape): boolean {
  return JSON.stringify([a.collections]) === JSON.stringify([b.collections]);
}

/** One stored row, all origins: a row's origin is null for a drawer shared across sites. */
export interface StoredRow {
  origin: string | null;
  key: string;
  value: unknown;
}

/** `row` carried through a migration: renames first, then drops, then defaults for fields still missing. */
export function migrateValue(m: DataMigration, value: unknown): unknown {
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = { ...value };
  for (const [from, to] of Object.entries(m.rename ?? {})) {
    if (hasOwn(out, from)) { if (!hasOwn(out, to)) out[to] = out[from]; delete out[from]; }
  }
  for (const f of m.drop ?? []) delete out[f];
  for (const [f, d] of Object.entries(m.defaults ?? {})) {
    if (!hasOwn(out, f) || out[f] === undefined || out[f] === null) out[f] = d;
  }
  return out;
}

/** The renames of `m` that would overwrite a different value already under the destination field of `value`. */
function renameCollisions(m: DataMigration, value: unknown): Array<[string, string]> {
  if (!isRecord(value)) return [];
  const out: Array<[string, string]> = [];
  // Renames apply in order, so a destination an earlier rename filled counts as held.
  const held: Record<string, unknown> = { ...value };
  for (const [from, to] of Object.entries(m.rename ?? {})) {
    if (!hasOwn(held, from)) continue;
    if (hasOwn(held, to) && JSON.stringify(held[from]) !== JSON.stringify(held[to])) out.push([from, to]);
    else if (!hasOwn(held, to)) held[to] = held[from];
    delete held[from];
  }
  return out;
}

export type ShapeChange =
  | { ok: true; migrated: StoredRow[] }
  | { ok: false; reasons: string[] };

/**
 * Whether `next` may replace `prev` given the rows stored under the shim. `migrated` are the rows
 * a `migrate` entry rewrote, which the caller writes in the same transaction as the shape. Ask this
 * before every write of the shape: a commit, an import, a promotion to global, a restore.
 */
export function checkShapeChange(prev: ShimDataShape | null, next: ShimDataShape | null, rows: readonly StoredRow[], options: { restoring?: boolean } = {}): ShapeChange {
  if (!next) return { ok: true, migrated: [] }; // undeclared: rows turn legacy, readers are told there is no shape
  if (!prev || sameShape(prev, next)) return { ok: true, migrated: [] };
  const reasons: string[] = [];
  if (next.version <= prev.version) {
    reasons.push(options.restoring
      ? `that version declares an older data shape (v${next.version}, now v${prev.version}) that readers and stored rows no longer match`
      : `the shape changed but data.version is ${next.version}; raise it above ${prev.version} whenever the shape changes`);
  }
  const breaks = breakingChanges(prev, next);
  const migrated: StoredRow[] = [];
  for (const [cname, why] of Object.entries(breaks)) {
    const mig = hasOwn(next.migrate, cname) ? next.migrate[cname] : undefined;
    if (!mig || !hasOwn(next.collections, cname)) {
      reasons.push(`data.${cname} ${why.join('; ')}, so stored rows would stop fitting. Add data.migrate.${cname} ({ rename?, defaults?, drop? }) or keep the field and add new ones as optional`);
    }
  }
  if (reasons.length) return { ok: false, reasons };
  const bad = new Map<string, number>();
  const collided = new Map<string, { n: number; pair: [string, string] }>();
  for (const row of rows) {
    const parts = splitRowKey(row.key);
    if (!parts || !hasOwn(next.collections, parts.collection)) continue;
    const wasExposed = prev !== null && rowIsExposed(prev, row.key, row.value);
    const mig = hasOwn(next.migrate, parts.collection) ? next.migrate[parts.collection] : undefined;
    // Only a row the old shape exposed is carried through the migration; a legacy row (never shown
    // to a reader, so its private fields were never shared) keeps its stored values.
    const migrates = wasExposed && mig !== undefined && hasOwn(breaks, parts.collection);
    const value = migrates && mig ? migrateValue(mig, row.value) : row.value;
    if (migrates && mig) {
      const hit = renameCollisions(mig, row.value)[0];
      if (hit) collided.set(parts.collection, { n: (collided.get(parts.collection)?.n ?? 0) + 1, pair: hit });
    }
    if (rowIsExposed(next, row.key, value)) {
      if (value !== row.value) migrated.push({ origin: row.origin, key: row.key, value });
    } else if (wasExposed) {
      bad.set(parts.collection, (bad.get(parts.collection) ?? 0) + 1);
    }
  }
  for (const [cname, n] of bad) {
    reasons.push(`${n} stored "${cname}" row${n === 1 ? '' : 's'} would not fit the new shape even after data.migrate; extend data.migrate.${cname} so every row fits`);
  }
  for (const [cname, { n, pair }] of collided) {
    reasons.push(`${n} stored "${cname}" row${n === 1 ? '' : 's'} already hold${n === 1 ? 's' : ''} a different value in "${pair[1]}" than in "${pair[0]}", so data.migrate.${cname}.rename would lose one of them. Merge them in the shim's own code first, or rename to a field name no row uses yet`);
  }
  return reasons.length ? { ok: false, reasons } : { ok: true, migrated };
}

// --- fixtures ---------------------------------------------------------------

function fixtureValue(collection: string, field: string, f: DataField, i: number): unknown {
  switch (f.type) {
    case 'string': return /url|link|href/i.test(field) ? `https://example.com/${collection}/${i}` : `${field} ${i}`;
    case 'number': return i * 10;
    case 'boolean': return i % 2 === 1;
    case 'list': return [`${field} ${i}`];
    case 'object': return {};
  }
}

/** Deterministic rows shaped by the declaration, for a build that must never see real rows. Optional fields are filled on odd rows only. */
export function fixtureRows(shape: ShimDataShape, perCollection = 3): StoredRow[] {
  const rows: StoredRow[] = [];
  for (const [cname, col] of Object.entries(shape.collections)) {
    for (let i = 1; i <= perCollection; i++) {
      const value: Record<string, unknown> = {};
      for (const [fname, f] of Object.entries(col.fields)) {
        if (f.optional && i % 2 === 0) continue;
        value[fname] = fixtureValue(cname, fname, f, i);
      }
      rows.push({ origin: null, key: rowKey(cname, `fixture-${i}`), value });
    }
  }
  return rows;
}

/** The declaration as text for a model: collections, fields and version, never rows. */
export function describeShimData(shape: ShimDataShape): string {
  const lines = [`version ${shape.version}`];
  for (const [cname, col] of Object.entries(shape.collections)) {
    const fields = Object.entries(col.fields).map(([f, d]) => `${f}: ${d.type}${d.optional ? '?' : ''}`).join(', ');
    lines.push(`${cname}/<id> { ${fields} }`);
  }
  return lines.join('\n');
}
