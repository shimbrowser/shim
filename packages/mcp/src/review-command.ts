// `shim review` — the static review of a `.shim` file, from the command line.
//
// It reads files and prints. It never runs anything from the file, never opens
// a socket and never calls a model: the review is `@shimbrowser/core/review`,
// a deterministic read of the file's rules and handler source.
//
// Exit codes: 0 the review passed; 1 it flagged something for a person to look
// at; 2 it blocked the file; 3 the input could not be read (a missing file,
// text that is not JSON, a file or policy it refuses), which includes a
// mistake in the command line: 2 here always means the file was blocked.

import * as fs from 'fs';
import {
  DEFAULT_POLICY, parsePolicy, reviewFile, reviewUpdate,
  type Finding, type ReviewPolicy, type ReviewReport, type UpdateReport, type Verdict,
} from '@shimbrowser/core/review';

export const REVIEW_EXIT = { pass: 0, flag: 1, block: 2, unreadable: 3 } as const;

/** The largest file the command reads. */
export const REVIEW_MAX_FILE_BYTES = 256 * 1024 * 1024;

export class ReviewInputError extends Error {}

// The one place text becomes output: control characters, escape sequences,
// bidirectional overrides and invisible characters are shown as \u{...}, so a
// hostile file can't repaint a terminal or make a report read differently
// from what it says. Newlines and tabs stay.
export function escapeForTerminal(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    const hidden = (c < 0x20 && c !== 0x0a && c !== 0x09) || (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f)
      || (c >= 0x202a && c <= 0x202e) || (c >= 0x2060 && c <= 0x2064) || (c >= 0x2066 && c <= 0x2069)
      || c === 0xfeff || c === 0xad || c === 0x061c || c === 0x2028 || c === 0x2029;
    out += hidden ? `\\u{${c.toString(16)}}` : ch;
  }
  return out;
}

// One field of a human line: everything escapeForTerminal escapes, and the line break and tab too, so a value taken from
// the file never contains a line break and can't start a line of its own. Every file-controlled field goes through this
// before it is joined into a line, whatever the last pass does.
export function field(text: string): string {
  return escapeForTerminal(text).replace(/\n/g, '\\u{a}').replace(/\t/g, '\\u{9}');
}
const fields = (items: readonly string[]): string => items.map(field).join(', ');

// JSON output: the characters JSON.stringify leaves raw that a terminal or a
// viewer may act on are written as JSON escapes (they only occur in strings).
export function escapeJson(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    const hidden = (c >= 0x7f && c <= 0x9f) || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e)
      || (c >= 0x2060 && c <= 0x2064) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff || c === 0xad || c === 0x061c;
    out += hidden ? `\\u${c.toString(16).padStart(4, '0')}` : ch;
  }
  return out;
}

// Reads one input file for the command: opened once (non-blocking, so a named pipe can't hang the open), checked on the
// OPEN descriptor (a regular file only: a pipe, a directory or a device is refused, and the size is the descriptor's),
// and read from that descriptor in chunks up to the limit plus one byte, so a file that grows after the check is still
// refused and nothing is ever read without a cap. The descriptor is closed whatever happens.
export function readInputFile(file: string, what: string, limit: number = REVIEW_MAX_FILE_BYTES): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new ReviewInputError(`${what} ${file} is not a regular file`);
    if (st.size > limit) throw new ReviewInputError(`${what} ${file} is ${st.size} bytes, over the ${limit} byte limit`);
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= limit) {
      const chunk = Buffer.allocUnsafe(Math.min(1 << 20, limit + 1 - total));
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
    }
    if (total > limit) throw new ReviewInputError(`${what} ${file} is over the ${limit} byte limit`);
    return Buffer.concat(chunks, total).toString('utf8');
  } catch (e) {
    if (e instanceof ReviewInputError) throw e;
    throw new ReviewInputError(`cannot read ${what} ${file}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

function readJson(file: string, what: string): unknown {
  const text = readInputFile(file, what);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ReviewInputError(`${what} ${file} is not JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export interface ReviewRequest { file: string; previous?: string; policy?: string }
export type ReviewOutcome =
  | { kind: 'review'; report: ReviewReport }
  | { kind: 'update'; report: UpdateReport };

export type ReviewRunner = (req: ReviewRequest) => ReviewOutcome;

export function reviewTarget(req: ReviewRequest): ReviewOutcome {
  let policy: ReviewPolicy = DEFAULT_POLICY;
  if (req.policy !== undefined) {
    const parsed = parsePolicy(readJson(req.policy, 'policy file'));
    if (!parsed) throw new ReviewInputError(`policy file ${req.policy} is not a review policy: it is {"policyVersion":1,"block":[ids],"flag":[ids]}`);
    policy = parsed;
  }
  const next = readJson(req.file, 'file');
  if (req.previous !== undefined) {
    return { kind: 'update', report: reviewUpdate(readJson(req.previous, 'previous file'), next, { policy }) };
  }
  return { kind: 'review', report: reviewFile(next, { policy }) };
}

// An engine failure is its own outcome: 3, whatever the verdict or the policy says. A custom policy can't turn it
// into a pass (0), a flag (1) or a block (2).
export function reviewExitCode(outcome: ReviewOutcome): number {
  if (outcome.report.failure !== undefined) return REVIEW_EXIT.unreadable;
  return REVIEW_EXIT[outcome.report.verdict];
}

const VERDICT_WORD: Record<Verdict, string> = { pass: 'pass', flag: 'flag', block: 'block' };

function where(f: Finding): string {
  const w = f.where;
  const parts: string[] = [];
  if (w.shim) parts.push(`shim ${field(w.shim)}`);
  if (w.host) parts.push(`host ${field(w.host)}`);
  if (w.file) parts.push(`file ${field(w.file)}`);
  if (w.rule) parts.push(`rule ${field(w.rule)}`);
  if (w.handler) parts.push(`handler ${field(w.handler)}`);
  if (w.span) parts.push(`${w.span.line}:${w.span.column}`);
  return parts.join(', ');
}

function formatFindings(findings: Finding[], all: boolean, indent: string): string[] {
  const out: string[] = [];
  const shown = findings.filter((f) => all || f.action !== 'pass');
  for (const f of shown) {
    out.push(`${indent}${f.action.padEnd(5)} ${field(f.id)}  ${field(f.message)}`);
    const at = where(f);
    if (at) out.push(`${indent}      at ${at}`);
    if (f.evidence) out.push(`${indent}      > ${field(f.evidence)}`);
  }
  return out;
}

function formatSummary(r: ReviewReport, indent: string): string[] {
  const s = r.summary;
  const lines: string[] = [];
  if (s.matchHosts.length) lines.push(`${indent}runs on: ${fields(s.matchHosts)}`);
  if (s.hosts.thirdParty.length) lines.push(`${indent}other sites named: ${fields(s.hosts.thirdParty)}`);
  if (s.hosts.declared.length) lines.push(`${indent}declared fetch hosts: ${fields(s.hosts.declared)}`);
  if (s.channels.length) lines.push(`${indent}ways out: ${fields(s.channels)}`);
  if (s.apiSurfaces.length) lines.push(`${indent}api: ${fields(s.apiSurfaces)}`);
  if (s.permissions.length) lines.push(`${indent}permissions: ${fields(s.permissions)}`);
  lines.push(`${indent}code: ${s.code.handlers} handler${s.code.handlers === 1 ? '' : 's'}, ${s.code.bytes} characters, ${s.code.rules} rule${s.code.rules === 1 ? '' : 's'}`);
  return lines;
}

const CAVEAT = 'This is a static filter, not a proof. It cannot see values built at run time, code reached through an alias, or intent.';

export function formatReview(report: ReviewReport, all: boolean): string {
  if (report.failure !== undefined) return `review failed: the review could not complete (${field(report.failure)}), so nothing in the file can be vouched for`;
  const lines = [`review: ${field(report.name || '(unnamed)')} (${field(report.format)}) — ${VERDICT_WORD[report.verdict]}`];
  lines.push(...formatSummary(report, '  '));
  const own = formatFindings(report.findings, all, '  ');
  if (own.length) { lines.push(''); lines.push(...own); }
  for (const m of report.members ?? []) {
    lines.push('');
    lines.push(`  member: ${field(m.name || '(unnamed)')} — ${VERDICT_WORD[m.verdict]}`);
    lines.push(...formatSummary(m, '    '));
    lines.push(...formatFindings(m.findings, all, '    '));
  }
  if (report.limited) lines.push('', '  part of the file was over a limit and was not reviewed');
  if (report.verdict === 'pass' && !own.length) lines.push('', '  nothing was found that needs a person to look.');
  lines.push('', CAVEAT);
  return lines.join('\n');
}

export function formatUpdate(update: UpdateReport, all: boolean): string {
  if (update.failure !== undefined) return `review of an update failed: the review could not complete (${field(update.failure)}), so nothing in either file can be vouched for`;
  const lines = [`review of an update: ${field(update.next.name || '(unnamed)')} — ${VERDICT_WORD[update.verdict]} (earlier version: ${VERDICT_WORD[update.previous.verdict]}, new version: ${VERDICT_WORD[update.next.verdict]})`];
  const changes = formatFindings(update.findings, true, '  ');
  if (changes.length) { lines.push('', 'what the update adds:', ...changes); }
  const added = formatFindings(update.added, true, '  ');
  if (added.length) { lines.push('', 'new findings in the update:', ...added); }
  if (!changes.length && !added.length) lines.push('', '  the update adds nothing the review would flag.');
  if (all) { lines.push('', 'the new version in full:', formatReview(update.next, true)); }
  else lines.push('', CAVEAT);
  return lines.join('\n');
}
