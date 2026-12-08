// Harness for core's declared data shape (packages/core/src/shim-data.ts): what a shim's
// `spec.data` may say, which rows fit it, how a shape may change (stay readable or migrate
// every stored row), the fixtures a build sees, and that lint and the delta op carry it.
//
//   node out/packages/core/test/shim-data-harness.js
//
// Bare node.

import {
  breakingChanges, checkRowWrite, checkShapeChange, describeShimData, fixtureRows, keyInDeclaredCollection, migrateValue,
  parseShimData, rowIsExposed, shimDataProblems, splitRowKey, type ShimDataShape, type StoredRow,
} from '../src/shim-data';
import { applyDelta } from '../src/spec-delta';
import { lintSpec } from '../src/spec-lint';
import { diffWorkingCopy } from '../src/working-copy-diff';
import type { Spec } from '../src/types';

let failures = 0;
function check(label: string, cond: boolean, detail?: string): void {
  if (cond) console.log(`  ✓ ${label}`);
  else { failures++; console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

function shape(raw: unknown): ShimDataShape {
  const p = parseShimData(raw);
  if (!p.ok || !p.shape) throw new Error(`bad fixture: ${p.ok ? 'none' : p.problems.join('; ')}`);
  return p.shape;
}

const V1 = { version: 1, saved: { fields: { url: { type: 'string' }, note: { type: 'string', optional: true } } } };

console.log('declaration');
{
  check('absent is fine', shimDataProblems(undefined).length === 0 && shimDataProblems(null).length === 0);
  check('a valid shape parses', parseShimData(V1).ok);
  check('version must be a positive whole number', shimDataProblems({ ...V1, version: 0 }).length > 0 && shimDataProblems({ ...V1, version: 1.5 }).length > 0);
  check('a collection is required', shimDataProblems({ version: 1 }).some((p) => p.includes('no collection')));
  check('an unknown field type names the choices', shimDataProblems({ version: 1, a: { fields: { x: { type: 'date' } } } }).some((p) => p.includes('string | number')));
  check('an unknown key on a field is named', shimDataProblems({ version: 1, a: { fields: { x: { type: 'string', default: 1 } } } }).some((p) => p.includes('unknown key "default"')));
  check('migrate must name a declared collection', shimDataProblems({ ...V1, migrate: { other: {} } }).some((p) => p.includes('not declared')));
  check('a collection name with a slash is refused', shimDataProblems({ version: 1, 'a/b': { fields: { x: { type: 'string' } } } }).length > 0);
}

console.log('rows');
{
  const s = shape(V1);
  check('keys split at the first slash', JSON.stringify(splitRowKey('saved/https://a.com/x')) === JSON.stringify({ collection: 'saved', id: 'https://a.com/x' }) && splitRowKey('saved') === null && splitRowKey('/x') === null);
  check('a fitting row is accepted', checkRowWrite(s, 'saved/1', { url: 'https://a.com' }).ok);
  check('a value is judged as it is stored (a Date is a string)', !checkRowWrite(shape({ version: 1, saved: { fields: { meta: { type: 'object' } } } }), 'saved/1', { meta: new Date() }).ok && checkRowWrite(s, 'saved/1', { url: 'u', note: undefined }).ok);
  check('an optional field may be present', checkRowWrite(s, 'saved/1', { url: 'u', note: 'n' }).ok);
  const missing = checkRowWrite(s, 'saved/1', { note: 'n' });
  check('a missing required field is refused with the field named', !missing.ok && missing.reason.includes('"url"'));
  const wrongType = checkRowWrite(s, 'saved/1', { url: 5 });
  check('a wrong type says what was expected and found', !wrongType.ok && wrongType.reason.includes('must be string, got number'));
  const extra = checkRowWrite(s, 'saved/1', { url: 'u', other: 1 });
  check('an undeclared field says how to declare it', !extra.ok && extra.reason.includes('declare it'));
  check('a key outside the form is refused', !checkRowWrite(s, 'plain', { url: 'u' }).ok);
  check('an undeclared collection lists the declared ones', (() => { const r = checkRowWrite(s, 'nope/1', {}); return !r.ok && r.reason.includes('saved'); })());
  check('a non-object value is refused', !checkRowWrite(s, 'saved/1', 'text').ok && !checkRowWrite(s, 'saved/1', [1]).ok);
  check('legacy: a row that does not fit is not exposed', !rowIsExposed(s, 'saved/old', { link: 'x' }) && keyInDeclaredCollection(s, 'saved/old'));
  check('a private key is not in a declared collection', !keyInDeclaredCollection(s, 'cache/x'));
}

console.log('changing the shape');
{
  const v1 = shape(V1);
  const rows: StoredRow[] = [
    { origin: 'https://a.com', key: 'saved/1', value: { url: 'u1' } },
    { origin: 'https://b.com', key: 'saved/1', value: { url: 'u2', note: 'n' } },
    { origin: 'https://a.com', key: 'cache/x', value: 'private' },
    { origin: 'https://a.com', key: 'saved/legacy', value: { link: 'old' } },
  ];
  check('no shape before is always allowed', checkShapeChange(null, v1, rows).ok);
  check('the same shape is allowed', checkShapeChange(v1, shape(V1), rows).ok);
  const addOptional = shape({ version: 2, saved: { fields: { url: { type: 'string' }, note: { type: 'string', optional: true }, tag: { type: 'string', optional: true } } }, other: { fields: { a: { type: 'number' } } } });
  check('added optional fields and collections stay readable', Object.keys(breakingChanges(v1, addOptional)).length === 0 && checkShapeChange(v1, addOptional, rows).ok);
  const sameVersion = shape({ ...{ version: 1 }, saved: { fields: { url: { type: 'string' }, note: { type: 'string', optional: true }, tag: { type: 'string', optional: true } } } });
  const stale = checkShapeChange(v1, sameVersion, rows);
  check('a changed shape must raise the version', !stale.ok && stale.reasons.some((r) => r.includes('raise it above 1')));
  const required = shape({ version: 2, saved: { fields: { url: { type: 'string' }, note: { type: 'string', optional: true }, tag: { type: 'string' } } } });
  const refused = checkShapeChange(v1, required, rows);
  check('a new required field with no migration is refused naming the collection', !refused.ok && refused.reasons.some((r) => r.includes('data.migrate.saved')));
  const migrated = shape({ version: 2, saved: { fields: { url: { type: 'string' }, note: { type: 'string', optional: true }, tag: { type: 'string' } } }, migrate: { saved: { defaults: { tag: 'none' } } } });
  const ok = checkShapeChange(v1, migrated, rows);
  check('a migration with a default rewrites the stored rows that fit', ok.ok && ok.migrated.length === 3 - 1 && ok.migrated.every((r) => (r.value as { tag?: string }).tag === 'none'), JSON.stringify(ok));
  check('the migrated rows keep their origin (rows are identified by origin and key)', ok.ok && ok.migrated.some((r) => r.origin === 'https://b.com' && r.key === 'saved/1'));
  const renamed = shape({ version: 2, saved: { fields: { href: { type: 'string' }, note: { type: 'string', optional: true } } }, migrate: { saved: { rename: { url: 'href' } } } });
  const r = checkShapeChange(v1, renamed, rows);
  check('a rename migrates every exposed row', r.ok && r.migrated.every((x) => 'href' in (x.value as object) && !('url' in (x.value as object))));
  const badMig = shape({ version: 2, saved: { fields: { href: { type: 'string' }, extra: { type: 'number' } } }, migrate: { saved: { rename: { url: 'href' } } } });
  const stranded = checkShapeChange(v1, badMig, rows);
  check('a migration that leaves rows unfitting is refused with the count', !stranded.ok && stranded.reasons.some((x) => x.includes('2 stored "saved" rows')), JSON.stringify(stranded));
  const staged1 = shape({ version: 1, saved: { fields: { url: { type: 'string' }, note: { type: 'string', optional: true }, comment: { type: 'string', optional: true } } } });
  const staged2 = shape({ version: 2, saved: { fields: { url: { type: 'string' }, comment: { type: 'string', optional: true } } }, migrate: { saved: { rename: { note: 'comment' } } } });
  const stagedRows = [
    { origin: 'https://a.com', key: 'saved/1', value: { url: 'u', note: 'old note', comment: 'newer comment' } },
    { origin: 'https://a.com', key: 'saved/2', value: { url: 'u', note: 'same', comment: 'same' } },
    { origin: 'https://a.com', key: 'saved/3', value: { url: 'u', note: 'only note' } },
  ];
  const collided = checkShapeChange(staged1, staged2, stagedRows);
  check('a rename onto a field that holds a different value is refused before any row is written', !collided.ok && collided.reasons.some((x) => x.includes('1 stored "saved" row') && x.includes('"comment"') && x.includes('"note"')), JSON.stringify(collided));
  const twoSources1 = shape({ version: 1, saved: { fields: { url: { type: 'string' }, a: { type: 'string', optional: true }, b: { type: 'string', optional: true } } } });
  const twoSources2 = shape({ version: 2, saved: { fields: { url: { type: 'string' }, c: { type: 'string', optional: true } } }, migrate: { saved: { rename: { a: 'c', b: 'c' } } } });
  const merged = checkShapeChange(twoSources1, twoSources2, [{ origin: 'https://a.com', key: 'saved/1', value: { url: 'u', a: 'one', b: 'two' } }]);
  check('two fields renamed into one destination with different values are refused', !merged.ok && merged.reasons.some((x) => x.includes('"c"')), JSON.stringify(merged));
  check('two sources that agree, or only one present, still merge', checkShapeChange(twoSources1, twoSources2, [{ origin: 'https://a.com', key: 'saved/1', value: { url: 'u', a: 'x', b: 'x' } }, { origin: 'https://a.com', key: 'saved/2', value: { url: 'u', b: 'y' } }]).ok);
  const selfRename = shimDataProblems({ version: 2, saved: { fields: { url: { type: 'string' }, note: { type: 'string', optional: true } } }, migrate: { saved: { rename: { note: 'note' } } } });
  check('a rename of a field to itself is refused with an actionable reason', selfRename.some((x) => x.includes('"note"') && x.includes('remove that entry')), JSON.stringify(selfRename));
  const noClash = checkShapeChange(staged1, staged2, stagedRows.slice(1));
  check('equal values or a missing destination still rename', noClash.ok && noClash.migrated.length === 2, JSON.stringify(noClash));
  const legacyRows: StoredRow[] = [
    { origin: 'https://a.com', key: 'saved/ok', value: { url: 'u', note: 'n' } },
    { origin: 'https://a.com', key: 'saved/legacy', value: { url: 'u', note: 5 } },
  ];
  const dropNote = shape({ version: 2, saved: { fields: { url: { type: 'string' }, tag: { type: 'string' } } }, migrate: { saved: { drop: ['note'], defaults: { tag: 'none' } } } });
  const legacyChange = checkShapeChange(v1, dropNote, legacyRows);
  check('a legacy row that would fit only after the migration is left untouched', legacyChange.ok && legacyChange.migrated.length === 1 && legacyChange.migrated[0]?.key === 'saved/ok', JSON.stringify(legacyChange));
  const removed = shape({ version: 2, other: { fields: { a: { type: 'number' } } } });
  check('removing a collection is refused', !checkShapeChange(v1, removed, rows).ok);
  const retyped = shape({ version: 2, saved: { fields: { url: { type: 'number' }, note: { type: 'string', optional: true } } } });
  check('a type change needs a migration', !checkShapeChange(v1, retyped, rows).ok);
  const older = checkShapeChange(addOptional, v1, rows, { restoring: true });
  check('restoring an older shape says so (not "raise the version")', !older.ok && older.reasons.some((x) => x.includes('older data shape')));
  check('a legacy row is not counted against a change', ok.ok && !ok.migrated.some((x) => x.key === 'saved/legacy'));
  check('clearing the declaration is allowed (rows turn legacy)', checkShapeChange(v1, null, rows).ok);
  check('migrateValue renames, drops, defaults in that order', JSON.stringify(migrateValue({ rename: { a: 'b' }, drop: ['c'], defaults: { d: 1 } }, { a: 1, c: 2 })) === JSON.stringify({ b: 1, d: 1 }));
}

console.log('fixtures');
{
  const s = shape({ version: 1, saved: { fields: { url: { type: 'string' }, n: { type: 'number' }, done: { type: 'boolean', optional: true } } } });
  const rows = fixtureRows(s);
  check('three rows per collection by default', rows.length === 3);
  check('every fixture row fits the shape', rows.every((r) => rowIsExposed(s, r.key, r.value)));
  check('fixtures are deterministic', JSON.stringify(fixtureRows(s)) === JSON.stringify(rows));
  check('fixtures are made up, never real rows', rows.every((r) => r.key.includes('fixture-') && r.origin === null));
  check('optional fields appear on some rows only', rows.some((r) => 'done' in (r.value as object)) && rows.some((r) => !('done' in (r.value as object))));
  check('the shape reads back as text for a model', describeShimData(s).includes('saved/<id> { url: string, n: number, done: boolean? }'));
}

console.log('spec, delta and lint');
{
  const base: Spec = { id: 's', match: { hosts: ['a.com'] }, rules: [] };
  const set = applyDelta(base, [{ op: 'set-data', data: V1 }]);
  check('set-data stores the declaration', JSON.stringify(set.data) === JSON.stringify(V1));
  check('set-data with nothing clears it', applyDelta(set, [{ op: 'set-data' }]).data === undefined && !('data' in applyDelta(set, [{ op: 'set-data' }])));
  check('the input spec is untouched', base.data === undefined);
  check('lint accepts a valid shape', lintSpec(set).errors.every((e) => !e.startsWith('data:')));
  check('lint rejects a bad one with a data: reason', lintSpec({ ...base, data: { version: 'x' } }).errors.some((e) => e.startsWith('data: data.version')));
  const state = { spec: base, handlers: {} };
  const diff = diffWorkingCopy(state, { 'shim.json': JSON.stringify(set) });
  check('a working copy that adds data diffs to set-data', diff.ops.some((o) => o.op === 'set-data'));
}

if (failures > 0) { console.error(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
