// A small, bounded JavaScript lexer for the static reviewer (review.ts).
//
// It tells code from text: identifiers, numbers, strings, template literals,
// regex literals, punctuators and comments, so a comment that mentions
// `document.cookie` is not a read and the string "coo" + "kie" is an
// assembly. It is a tokenizer, not a parser: it never builds a tree, never
// evaluates anything, and its work is linear in the input with hard caps on
// tokens, template nesting and literal scans, so hostile source cannot make it
// run long. Strings keep their decoded value (bounded) so the reviewer sees
// what the engine would see after escapes are resolved.

export type TokKind = 'id' | 'num' | 'str' | 'tpl' | 're' | 'p';

export interface Tok {
  k: TokKind;
  // id/num/p/re: the source text. str/tpl: the decoded value, cut at MAX_STR_VALUE.
  v: string;
  s: number; // start offset in the source
  e: number; // end offset
  // str/tpl: the literal's full decoded length, which `v` may have cut short.
  len?: number;
  // str/tpl: escapes (\x, \u) that spell a plain printable ASCII character.
  esc?: number;
  // str/tpl: the value is not exactly what the engine would hold (a legacy octal escape, an escape that is a syntax
  // error, an unterminated literal, a raw carriage return in a template that the engine normalises).
  inexact?: true;
  // tpl: 'full' has no substitution; 'head' opens one; 'mid' sits between two; 'tail' ends the last.
  tpl?: 'full' | 'head' | 'mid' | 'tail';
}

export interface Comment { s: number; e: number; line: boolean }

export interface LexResult {
  toks: Tok[];
  comments: Comment[];
  // The caps stopped the scan: what follows was not read.
  truncated: boolean;
  // Offset where the scan stopped, when truncated.
  stoppedAt: number;
  // Slashes the lexer could not decide between division and a regex, and
  // regexes it could not finish reading. The reviewer reports each: the lexer
  // never silently picks a reading.
  ambiguities: { at: number; why: string }[];
}

export const MAX_TOKENS = 150_000;
export const MAX_STR_VALUE = 4096;
const MAX_TPL_DEPTH = 48;
const MAX_REGEX_SCAN = 4096;

const PUNCTS = [
  '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '**',
];

const REGEX_AFTER_WORD = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);

function isIdStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 95 || c >= 128;
}
function isDigit(c: number): boolean { return c >= 48 && c <= 57; }
function isIdPart(c: number): boolean { return isIdStart(c) || isDigit(c); }
function isHex(c: number): boolean {
  return isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

interface Quasi { value: string; len: number; esc: number; end: number; closedBy: '`' | '${' | ''; inexact: boolean }

// Reads a template segment from `i` (just past the backtick or the closing
// brace of a substitution) to the next backtick or `${`.
function readQuasi(src: string, start: number): Quasi {
  let i = start;
  let out = '';
  let len = 0;
  let esc = 0;
  let inexact = false;
  const n = src.length;
  const push = (text: string): void => {
    len += text.length;
    if (out.length < MAX_STR_VALUE) out += text;
  };
  while (i < n) {
    const ch = src.charCodeAt(i);
    if (ch === 96) return { value: out, len, esc, end: i + 1, closedBy: '`', inexact };
    if (ch === 36 && src.charCodeAt(i + 1) === 123) return { value: out, len, esc, end: i + 2, closedBy: '${', inexact };
    if (ch === 92) {
      const r = readEscape(src, i);
      push(r.text);
      esc += r.printableEscape ? 1 : 0;
      if (r.inexact) inexact = true;
      i = r.end;
      continue;
    }
    if (ch === 13) inexact = true;
    push(src[i] ?? '');
    i += 1;
  }
  return { value: out, len, esc, end: n, closedBy: '', inexact: true };
}

interface Escape { text: string; end: number; printableEscape: boolean; inexact?: true }

// Decodes the escape at `i` (a backslash). Unknown escapes stand for the
// character itself, as in JavaScript.
function readEscape(src: string, i: number): Escape {
  const next = src[i + 1];
  if (next === undefined) return { text: '', end: i + 1, printableEscape: false };
  switch (next) {
    case 'n': return { text: '\n', end: i + 2, printableEscape: false };
    case 't': return { text: '\t', end: i + 2, printableEscape: false };
    case 'r': return { text: '\r', end: i + 2, printableEscape: false };
    case 'b': return { text: '\b', end: i + 2, printableEscape: false };
    case 'f': return { text: '\f', end: i + 2, printableEscape: false };
    case 'v': return { text: '\v', end: i + 2, printableEscape: false };
    case '0': return isDigit(src.charCodeAt(i + 2)) ? { text: '\0', end: i + 2, printableEscape: false, inexact: true } : { text: '\0', end: i + 2, printableEscape: false };
    case '\r': return { text: '', end: src[i + 2] === '\n' ? i + 3 : i + 2, printableEscape: false };
    case '\n': return { text: '', end: i + 2, printableEscape: false };
    case 'x': {
      if (isHex(src.charCodeAt(i + 2)) && isHex(src.charCodeAt(i + 3))) {
        const code = parseInt(src.slice(i + 2, i + 4), 16);
        return { text: String.fromCharCode(code), end: i + 4, printableEscape: code >= 0x20 && code <= 0x7e };
      }
      return { text: 'x', end: i + 2, printableEscape: false, inexact: true };
    }
    case 'u': {
      if (src[i + 2] === '{') {
        let j = i + 3;
        while (j < src.length && j < i + 12 && isHex(src.charCodeAt(j))) j += 1;
        if (src[j] === '}' && j > i + 3) {
          const code = parseInt(src.slice(i + 3, j), 16);
          if (code <= 0x10ffff) {
            return { text: String.fromCodePoint(code), end: j + 1, printableEscape: code >= 0x20 && code <= 0x7e };
          }
        }
        return { text: 'u', end: i + 2, printableEscape: false, inexact: true };
      }
      if (isHex(src.charCodeAt(i + 2)) && isHex(src.charCodeAt(i + 3)) && isHex(src.charCodeAt(i + 4)) && isHex(src.charCodeAt(i + 5))) {
        const code = parseInt(src.slice(i + 2, i + 6), 16);
        return { text: String.fromCharCode(code), end: i + 6, printableEscape: code >= 0x20 && code <= 0x7e };
      }
      return { text: 'u', end: i + 2, printableEscape: false, inexact: true };
    }
    default: return isDigit(next.charCodeAt(0)) ? { text: next, end: i + 2, printableEscape: false, inexact: true } : { text: next, end: i + 2, printableEscape: false };
  }
}

type SlashReading = 'regex' | 'division' | 'ambiguous';

// What a `/` means after the previous token. `prevParen` says whether the `)`
// just before closed the head of an if, while, for or with (a regex follows)
// or something else (division); `prevBrace` says whether the `}` closed a
// block (a statement may follow), an object literal (division) or unknown.
function slashReading(prev: Tok | undefined, prevPrev: Tok | undefined, prevParen: 'cond' | 'other' | 'maybe', prevBrace: 'block' | 'object' | 'unknown'): SlashReading {
  if (!prev) return 'regex';
  if (prev.k === 'num' || prev.k === 'str' || prev.k === 're') return 'division';
  if (prev.k === 'tpl') return prev.tpl === 'head' || prev.tpl === 'mid' ? 'regex' : 'division';
  if (prev.k === 'id') {
    // a property named like a keyword (obj.return) is a value
    if (prevPrev && prevPrev.k === 'p' && (prevPrev.v === '.' || prevPrev.v === '?.')) return 'division';
    return REGEX_AFTER_WORD.has(prev.v) ? 'regex' : 'division';
  }
  if (prev.v === ')') return prevParen === 'cond' ? 'regex' : prevParen === 'maybe' ? 'ambiguous' : 'division';
  if (prev.v === ']') return 'division';
  if (prev.v === '}') return prevBrace === 'object' ? 'division' : 'ambiguous';
  if (prev.v === '++' || prev.v === '--') return 'ambiguous';
  return 'regex';
}

const COND_WORDS = new Set(['if', 'while', 'for', 'with']);

// What a `(` opens. After if/while/for/with it is a condition head, unless the
// word is a property (`obj.if(x)`), which makes it an ordinary call. Where the
// word could also be a method name in an object or class body (right after a
// brace or a comma), it is `maybe`, and a slash after its `)` is reported as
// ambiguous. `for await (` is a head too.
function parenKind(toks: Tok[]): 'cond' | 'other' | 'maybe' {
  const word = toks[toks.length - 1];
  if (!word || word.k !== 'id') return 'other';
  let prior = toks[toks.length - 2];
  let name = word.v;
  if (name === 'await' && prior && prior.k === 'id' && prior.v === 'for') { name = 'for'; prior = toks[toks.length - 3]; }
  if (!COND_WORDS.has(name)) return 'other';
  if (prior && prior.k === 'p' && (prior.v === '.' || prior.v === '?.')) return 'other';
  if (prior && prior.k === 'p' && (prior.v === ',' || prior.v === '{')) return 'maybe';
  return 'cond';
}

// Whether a `{` opens an object literal (after an operator, an opening
// bracket, a comma, `return`, ...) or a block.
function braceKind(prev: Tok | undefined): 'block' | 'object' | 'unknown' {
  if (!prev) return 'block';
  if (prev.k === 'id') return REGEX_AFTER_WORD.has(prev.v) && prev.v !== 'else' && prev.v !== 'do' ? 'object' : 'block';
  if (prev.k !== 'p') return 'unknown';
  if (prev.v === ')' || prev.v === ';' || prev.v === '{' || prev.v === '}' || prev.v === '=>') return 'block';
  if (prev.v === ':') return 'unknown';
  return 'object';
}

export function lex(src: string): LexResult {
  const toks: Tok[] = [];
  const comments: Comment[] = [];
  const n = src.length;
  // One entry per open `${`: the count of `{` opened inside it.
  const tplStack: number[] = [];
  const ambiguities: { at: number; why: string }[] = [];
  // One entry per open bracket: what it was opened as.
  const parenStack: ('cond' | 'other' | 'maybe')[] = [];
  const braceStack: ('block' | 'object' | 'unknown')[] = [];
  let prevParen: 'cond' | 'other' | 'maybe' = 'other';
  let prevBrace: 'block' | 'object' | 'unknown' = 'unknown';
  let i = 0;
  let truncated = false;

  while (i < n) {
    if (toks.length >= MAX_TOKENS) { truncated = true; break; }
    const c = src.charCodeAt(i);
    // whitespace, including the Unicode spaces and line terminators
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 || c === 0xa0 || c === 0xfeff || c === 0x2028 || c === 0x2029) { i += 1; continue; }
    const next = src.charCodeAt(i + 1);
    if (c === 47 && next === 47) {
      let j = i + 2;
      while (j < n && src.charCodeAt(j) !== 10 && src.charCodeAt(j) !== 13 && src.charCodeAt(j) !== 0x2028 && src.charCodeAt(j) !== 0x2029) j += 1;
      comments.push({ s: i, e: j, line: true });
      i = j;
      continue;
    }
    if (c === 47 && next === 42) {
      const close = src.indexOf('*/', i + 2);
      const j = close < 0 ? n : close + 2;
      comments.push({ s: i, e: j, line: false });
      i = j;
      continue;
    }
    if (c === 34 || c === 39) {
      let j = i + 1;
      let out = '';
      let len = 0;
      let esc = 0;
      let inexactSeen = false;
      let inexact = true;
      while (j < n) {
        const ch = src.charCodeAt(j);
        if (ch === c) { j += 1; inexact = inexactSeen; break; }
        if (ch === 10 || ch === 13) break; // unterminated: stop at the line end
        if (ch === 92) {
          const r = readEscape(src, j);
          len += r.text.length;
          if (out.length < MAX_STR_VALUE) out += r.text;
          esc += r.printableEscape ? 1 : 0;
          if (r.inexact) inexactSeen = true;
          j = r.end;
          continue;
        }
        len += 1;
        if (out.length < MAX_STR_VALUE) out += src[j] ?? '';
        j += 1;
      }
      toks.push({ k: 'str', v: out, s: i, e: j, len, esc, ...(inexact ? { inexact: true as const } : {}) });
      i = j;
      continue;
    }
    if (c === 96) {
      const q = readQuasi(src, i + 1);
      if (q.closedBy === '${') {
        if (tplStack.length >= MAX_TPL_DEPTH) { truncated = true; break; }
        tplStack.push(0);
        toks.push({ k: 'tpl', v: q.value, s: i, e: q.end, len: q.len, esc: q.esc, tpl: 'head', ...(q.inexact ? { inexact: true as const } : {}) });
      } else {
        toks.push({ k: 'tpl', v: q.value, s: i, e: q.end, len: q.len, esc: q.esc, tpl: 'full', ...(q.inexact ? { inexact: true as const } : {}) });
      }
      i = q.end;
      continue;
    }
    if (isDigit(c) || (c === 46 && isDigit(next))) {
      let j = i + 1;
      while (j < n) {
        const ch = src.charCodeAt(j);
        if (isIdPart(ch) || ch === 46) { j += 1; continue; }
        if ((ch === 43 || ch === 45) && (src[j - 1] === 'e' || src[j - 1] === 'E') && !/^0[xX]/.test(src.slice(i, i + 2))) { j += 1; continue; }
        break;
      }
      toks.push({ k: 'num', v: src.slice(i, j), s: i, e: j });
      i = j;
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdPart(src.charCodeAt(j))) j += 1;
      toks.push({ k: 'id', v: src.slice(i, j), s: i, e: j });
      i = j;
      continue;
    }
    if (c === 125 && tplStack.length > 0) {
      const top = tplStack[tplStack.length - 1] ?? 0;
      if (top === 0) {
        tplStack.pop();
        const q = readQuasi(src, i + 1);
        if (q.closedBy === '${') {
          if (tplStack.length >= MAX_TPL_DEPTH) { truncated = true; break; }
          tplStack.push(0);
          toks.push({ k: 'tpl', v: q.value, s: i, e: q.end, len: q.len, esc: q.esc, tpl: 'mid', ...(q.inexact ? { inexact: true as const } : {}) });
        } else {
          toks.push({ k: 'tpl', v: q.value, s: i, e: q.end, len: q.len, esc: q.esc, tpl: 'tail', ...(q.inexact ? { inexact: true as const } : {}) });
        }
        i = q.end;
        continue;
      }
      tplStack[tplStack.length - 1] = top - 1;
    } else if (c === 123 && tplStack.length > 0) {
      tplStack[tplStack.length - 1] = (tplStack[tplStack.length - 1] ?? 0) + 1;
    }
    const reading = c === 47 ? slashReading(toks[toks.length - 1], toks[toks.length - 2], prevParen, prevBrace) : 'division';
    if (c === 47 && reading !== 'division') {
      let j = i + 1;
      let inClass = false;
      let ok = false;
      const limit = Math.min(n, i + MAX_REGEX_SCAN);
      while (j < limit) {
        const ch = src.charCodeAt(j);
        if (ch === 10 || ch === 13) break;
        if (ch === 92) { j += 2; continue; }
        if (ch === 91) inClass = true;
        else if (ch === 93) inClass = false;
        else if (ch === 47 && !inClass) { ok = true; j += 1; break; }
        j += 1;
      }
      if (!ok) {
        ambiguities.push({ at: i, why: 'a slash where a regex may start has no end on its line within the limit' });
      } else {
        if (reading === 'ambiguous') ambiguities.push({ at: i, why: 'a slash that could be division or the start of a regex' });
        while (j < n && isIdPart(src.charCodeAt(j))) j += 1;
        toks.push({ k: 're', v: src.slice(i, j), s: i, e: j });
        i = j;
        continue;
      }
    }
    let punct = src[i] ?? '';
    for (const p of PUNCTS) {
      if (src.startsWith(p, i)) { punct = p; break; }
    }
    if (punct === '(') {
      parenStack.push(parenKind(toks));
    } else if (punct === ')') {
      prevParen = parenStack.pop() ?? 'other';
    } else if (punct === '{') {
      braceStack.push(braceKind(toks[toks.length - 1]));
    } else if (punct === '}') {
      prevBrace = braceStack.pop() ?? 'unknown';
    }
    toks.push({ k: 'p', v: punct, s: i, e: i + punct.length });
    i += punct.length;
  }
  return { toks, comments, truncated, stoppedAt: truncated ? i : n, ambiguities };
}

// Offsets of each line start, for turning an offset into a line and column.
export function lineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i += 1) {
    if (src.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export function lineCol(starts: number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) lo = mid; else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - (starts[lo] ?? 0) + 1 };
}

// Matching bracket for every `(`, `[` and `{` token, by index; -1 where the
// source is unbalanced. One pass with a stack, so it is linear.
export function matchBrackets(toks: Tok[]): Int32Array {
  const match = new Int32Array(toks.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (!t) continue;
    if (t.k === 'tpl') {
      // a template's substitution is bracketed by its own head/mid/tail tokens
      if (t.tpl === 'head' || t.tpl === 'mid') {
        if (t.tpl === 'mid') {
          const open = stack.pop();
          if (open !== undefined) { match[open] = i; match[i] = open; }
        }
        stack.push(i);
      } else if (t.tpl === 'tail') {
        const open = stack.pop();
        if (open !== undefined) { match[open] = i; match[i] = open; }
      }
      continue;
    }
    if (t.k !== 'p') continue;
    if (t.v === '(' || t.v === '[' || t.v === '{') stack.push(i);
    else if (t.v === ')' || t.v === ']' || t.v === '}') {
      const open = stack.pop();
      if (open !== undefined) { match[open] = i; match[i] = open; }
    }
  }
  return match;
}
