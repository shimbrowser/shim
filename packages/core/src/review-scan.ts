// The code scan behind the static reviewer (review.ts): one pass over a
// handler's token stream (review-lex.ts) that finds what the source reaches
// for. It reads tokens and never runs anything. Strings and comments are not
// code, so a comment that mentions `document.cookie` is not a read, and a
// string built from pieces ("coo" + "kie") is an assembly the scan reports.
//
// It is a filter, not a proof. It cannot see through a value built from page
// data or a network response, a function it can only reach through an alias
// (`const f = window; f[name]`), or a behavior that only shows at run time.
//
// Known limit: a relative address (a bare path, "/x") is read as the page's own origin, and it resolves against
// the document's base. A page whose <base href> names another host moves that, and the review does not see the
// page. It is kept because relative addresses are the dominant benign case; `document.baseURI` and anything built
// from it are unknown, never local, and `location` stays the page's own address.
//
// Folding string pieces is bounded: every fold computes the size of its result from the parts and is refused
// before anything is allocated, and the work of all of them is charged to one budget. Folded: `+` concatenation,
// a template literal with no substitution, toLowerCase / toUpperCase / trim of a literal, `'lit'.split('')
// .reverse().join('')`, a literal array's `.join(sep)` (optionally `.reverse()`d), `String.fromCharCode(numbers)`,
// `atob` / `unescape` / `decodeURIComponent` of a literal, parentheses and constants. Everything else (`repeat`,
// `padStart`, `padEnd`, `concat`, `replace`, `Array(n).fill`, spreads) is not folded: it reads as a run-time value.

import {
  lex, lineCol, lineStarts, matchBrackets, MAX_STR_VALUE, type Tok,
} from './review-lex';
import { classifyUrlText, extractHosts, htmlFacts, type Dest } from './review-hosts';

export interface RawFinding { id: string; s: number; e: number; message: string }

export type DoorKind =
  | 'fetch' | 'api.fetch' | 'xhr' | 'beacon' | 'websocket' | 'eventsource' | 'request' | 'media' | 'image'
  | 'dom-src' | 'html-resource' | 'worker' | 'import' | 'postmessage' | 'navigation' | 'window-open' | 'webrtc';

// A whole address the scan established exactly: every token that contributed was read in full, the expression is one
// whose result is computed exactly (a literal, a concatenation of such, `new URL(literal)` or `new URL(literal, literal)`
// resolved by the URL algorithm and taken as `.href` / `.toString()`), and nothing was dropped. It can be built only by
// this file, from such a value, so a product check that needs the whole request (`planCredentialRequest`,
// `checkFetchUrl`, the canonical hostname of the parsed URL) can be called only with one: a prefix, a value with data
// after it, a cut token or a constant does not compile as one. Anything else is partial (a host may be known) or unknown.
declare const establishedBrand: unique symbol;
export type EstablishedUrl = string & { readonly [establishedBrand]: true };
const established = (value: string): EstablishedUrl => value as EstablishedUrl;

export interface Door {
  kind: DoorKind;
  s: number;
  e: number;
  dest: Dest;
  // The address is a literal prefix followed by run-time data.
  viaData: boolean;
  // The address was assembled or decoded from pieces rather than written out.
  obf: boolean;
  // The whole address, when it is one complete literal (no data after it, no constant, no alternatives).
  literalUrl?: EstablishedUrl;
  // An api.fetch call whose own options object (a literal) has a top-level `secrets` key: the names it lists when that
  // is a non-empty array of string literals, or null when it is anything else (empty, a variable, a spread).
  secrets?: { names: string[] | null; headers: Record<string, string | number | boolean | null> | null };
  // An api.fetch call's first two arguments, each only when it is one complete literal string (a composition's
  // `window.api.fetch(host, path)` reads them as a host and a path).
  args?: { first?: string; second?: string };
}

export interface CodeScan {
  findings: RawFinding[];
  doors: Door[];
  literalHosts: { host: string; s: number }[];
  surfaces: string[];
  // Offsets of conditions that test time, randomness or a large count.
  gates: { s: number; e: number }[];
  truncated: boolean;
}

const GLOBAL_ALIASES = new Set(['window', 'globalThis', 'self', 'top', 'parent', 'frames', 'unsafeWindow']);
const DOM_URL_ATTRS = new Set(['src', 'srcset', 'data', 'poster', 'action', 'formaction']);
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const KEY_EVENTS = new Set(['keydown', 'keypress', 'keyup', 'beforeinput', 'input']);
const CLIPBOARD_EVENTS = new Set(['paste', 'copy', 'cut']);
const SECRET_KEY = ['token', 'auth', 'session', 'jwt', 'secret', 'password', 'passwd', 'credential', 'csrf', 'bearer', 'apikey', 'api_key', 'api-key'];
const CREDENTIAL_NEEDLES = [
  'type=password', 'type="password"', "type='password'", 'current-password', 'new-password', 'one-time-code',
  'cc-number', 'cc-csc', 'cc-exp', 'cardnumber', 'name=password', 'name="password"', "name='password'", 'name=passwd',
  'autocomplete=password', 'securitycode',
];
const GATE_WORDS = new Set(['Date', 'getTime', 'getDay', 'getHours', 'getMinutes', 'getMonth', 'getFullYear', 'getDate', 'toISOString']);
const MAX_ARG_SCAN = 4000;
const MAX_FOLD = 16384;
const MAX_FOLD_WORK = 4_000_000;
// Every assignment operator, plain and compound: `el.innerHTML += x` writes too.
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=']);
const STATEMENT_WORDS = new Set(['var', 'let', 'const', 'function', 'return', 'if', 'for', 'while', 'switch', 'try', 'throw', 'class']);

// What a browser sees of a URL's scheme: ASCII whitespace and control characters dropped.
function stripControl(text: string): string {
  let out = '';
  for (const ch of text) {
    if (ch.charCodeAt(0) > 0x20) out += ch;
  }
  return out;
}

// A string literal that is a base64 data: image or font from start to end,
// checked over its whole span in the source and not the part the lexer kept:
// the prefix is the author's to choose, so only the full span can vouch for it.
function cleanDataUri(src: string, t: Tok): boolean {
  if (t.k !== 'str' && !(t.k === 'tpl' && t.tpl === 'full')) return false;
  const body = src.slice(t.s + 1, t.e - 1);
  const head = body.slice(0, 40).toLowerCase();
  if (!(head.startsWith('data:image/') || head.startsWith('data:font/') || head.startsWith('data:application/font'))) return false;
  const comma = body.indexOf(',');
  if (comma < 0 || comma > 100) return false;
  if (!body.slice(5, comma).toLowerCase().endsWith(';base64')) return false;
  for (let i = comma + 1; i < body.length; i += 1) {
    const c = body.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 47 || c === 61;
    if (!ok) return false;
  }
  return true;
}

function ascii(c: number): boolean { return c < 128; }

// Trailing `=` padding removed by index: a pattern like /=+$/ re-walks every run of `=`, which is quadratic on hostile text.
export function stripTrailingEquals(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 61) end -= 1;
  return text.slice(0, end);
}

function b64decode(input: string): string | null {
  const s = stripTrailingEquals(input.replace(/-/g, '+').replace(/_/g, '/'));
  if (s.length === 0 || s.length > MAX_STR_VALUE || s.length % 4 === 1) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let bits = 0;
  let acc = 0;
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const v = alphabet.indexOf(s[i] ?? '');
    if (v < 0) return null;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((acc >> bits) & 0xff);
      acc &= (1 << bits) - 1;
    }
  }
  return out;
}

// ECMAScript's `unescape` (Annex B), written out: `%uXXXX` is one UTF-16 unit, `%XX` is one unit below 256, and anything
// else stays as it is. It is not URI decoding, which reads UTF-8 and throws on bytes that aren't.
function jsUnescape(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i] ?? '';
    if (c === '%') {
      const u = /^[0-9a-fA-F]{4}$/.test(input.slice(i + 2, i + 6)) && input[i + 1] === 'u';
      if (u) { out += String.fromCharCode(parseInt(input.slice(i + 2, i + 6), 16)); i += 5; continue; }
      if (/^[0-9a-fA-F]{2}$/.test(input.slice(i + 1, i + 3))) { out += String.fromCharCode(parseInt(input.slice(i + 1, i + 3), 16)); i += 2; continue; }
    }
    out += c;
  }
  return out;
}
// The engine's own `atob` (forgiving base64, Latin-1 result), or null when it is missing or throws on the input.
function engineAtob(input: string): string | null {
  const f = (globalThis as { atob?: (s: string) => string }).atob;
  if (typeof f !== 'function') return null;
  try { return f(input); } catch (_) { return null; }
}
function percentDecode(input: string): string | null {
  try { return decodeURIComponent(input); } catch (_) { return null; }
}

interface Chain { segs: string[]; raw: string[]; end: number; obf: boolean; dyn: boolean }
interface StrExpr { v: string; pieces: string[]; decoded: boolean; end: number; complete: boolean; viaConst?: boolean; exact: boolean }
interface DestInfo { dest: Dest; viaData: boolean; obf: boolean; alts?: DestInfo[]; url?: EstablishedUrl; args?: { first?: string; second?: string }; secrets?: { names: string[] | null; headers: Record<string, string | number | boolean | null> | null } }

export function scanCode(src: string): CodeScan {
  const lx = lex(src);
  const toks = lx.toks;
  const n = toks.length;
  const match = matchBrackets(toks);
  const findings: RawFinding[] = [];
  const doors: Door[] = [];
  const literalHosts: { host: string; s: number }[] = [];
  const surfaces = new Set<string>();
  const gates: { s: number; e: number }[] = [];
  const consts = new Map<string, { v: string; pieces: string[]; decoded: boolean }>();
  const ambiguousNames = new Set<string>();
  // Every value a name was declared with, so a name declared twice still shows a host any declaration gives it.
  // Each candidate's destination is judged once, when it is declared or assigned, and looked up at references.
  const candidates = new Map<string, { v: string; pieces: string[]; decoded: boolean; dest: Dest }[]>();
  // Folding string pieces is bounded in the size of any value and in the total
  // work; past either it stops resolving and the scan says so.
  let foldWork = 0;
  let foldExceeded = false;
  const foldOk = (len: number): boolean => {
    foldWork += len;
    if (len > MAX_FOLD || foldWork > MAX_FOLD_WORK) { foldExceeded = true; return false; }
    return true;
  };
  const seen = new Set<string>();

  const add = (id: string, s: number, e: number, message: string): void => {
    const key = `${id}:${s}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ id, s, e, message });
  };
  const tk = (i: number): Tok | undefined => (i >= 0 && i < n ? toks[i] : undefined);
  // A string or template token whose whole value was read: the lexer cuts a decoded value at its limit.
  const tokenExact = (t: Tok): boolean => !(t.len !== undefined && t.len > t.v.length) && t.inexact !== true;
  const isP = (i: number, v: string): boolean => { const t = tk(i); return t !== undefined && t.k === 'p' && t.v === v; };
  const isId = (i: number, v?: string): boolean => { const t = tk(i); return t !== undefined && t.k === 'id' && (v === undefined || t.v === v); };
  const isStr = (t: Tok | undefined): t is Tok => t !== undefined && (t.k === 'str' || (t.k === 'tpl' && t.tpl === 'full'));

  // The end (exclusive token index) of the argument or expression starting at `lo`.
  function argEnd(lo: number): number {
    let j = lo;
    let steps = 0;
    while (j < n) {
      if (steps >= MAX_ARG_SCAN) { add('unscanned-source', toks[lo]?.s ?? 0, toks[lo]?.e ?? 0, 'an expression too long to read in full'); break; }
      steps += 1;
      // Every step is charged to the one work budget, so no number of calls can add up to a quadratic walk.
      foldWork += 1;
      if (foldWork > MAX_FOLD_WORK) { foldExceeded = true; break; }
      const t = toks[j];
      if (!t) break;
      if (t.k === 'p') {
        if (t.v === '(' || t.v === '[' || t.v === '{') {
          const m = match[j] ?? -1;
          if (m < 0) return j;
          j = m + 1;
          continue;
        }
        if (t.v === ',' || t.v === ')' || t.v === ']' || t.v === '}' || t.v === ';') return j;
      }
      if (t.k === 'tpl' && t.tpl === 'head') {
        const m = match[j] ?? -1;
        if (m < 0) return j;
        j = m + 1;
        continue;
      }
      if (t.k === 'id' && STATEMENT_WORDS.has(t.v)) return j;
      j += 1;
    }
    return j;
  }

  // One string-valued piece at `i` that ends before `hi`.
  function evalPiece(i: number, hi: number, depth: number): { v: string; decoded: boolean; end: number; partial: boolean; viaConst?: boolean; exact?: boolean } | null {
    if (i >= hi || depth > 6) return null;
    if (foldWork > MAX_FOLD_WORK) { foldExceeded = true; return null; }
    const t = tk(i);
    if (!t) return null;
    if (t.k === 'str' || (t.k === 'tpl' && t.tpl === 'full')) {
      let end = i + 1;
      let v = t.v;
      const decoded = false;
      // trailing string methods that only reshape the text
      while (isP(end, '.') && (isId(end + 1, 'toLowerCase') || isId(end + 1, 'toUpperCase') || isId(end + 1, 'trim')) && isP(end + 2, '(') && isP(end + 3, ')')) {
        v = isId(end + 1, 'toUpperCase') ? v.toUpperCase() : isId(end + 1, 'trim') ? v.trim() : v.toLowerCase();
        end += 4;
      }
      // 'abc'.split('').reverse().join('')
      if (isP(end, '.') && isId(end + 1, 'split') && isP(end + 2, '(')) {
        const close = match[end + 2] ?? -1;
        if (close > 0 && isP(close + 1, '.') && isId(close + 2, 'reverse') && isP(close + 3, '(') && isP(close + 4, ')')
          && isP(close + 5, '.') && isId(close + 6, 'join') && isP(close + 7, '(') && isP(close + 9, ')')) {
          const sep = tk(end + 3);
          const joiner = tk(close + 8);
          // Only join(''), which is what the value below is: any other separator is not read, never guessed at.
          // `split('')` with exactly that one argument: a limit (`split('', 3)`) is another call and is not modelled.
          if (isStr(sep) && sep.v === '' && close === end + 4 && isStr(joiner) && joiner.v === '' && foldOk(v.length)) {
            return { v: v.split('').reverse().join(''), decoded: true, end: close + 10, partial: false, exact: tokenExact(t) };
          }
        }
      }
      // A literal followed by a member or a call that isn't folded (`'a'.repeat(n)`, `'x'.replace(...)`, `'a'[0]`) is
      // not a prefix of its result: the result can be anything, so the piece is unreadable, never "the literal".
      if (end < hi && (isP(end, '.') || isP(end, '?.') || isP(end, '[') || isP(end, '('))) return null;
      return { v, decoded, end, partial: false, exact: tokenExact(t) };
    }
    if (t.k === 'tpl' && t.tpl === 'head') {
      return { v: t.v, decoded: false, end: match[i] !== undefined && (match[i] ?? -1) > 0 ? (match[i] ?? i) + 1 : i + 1, partial: true, exact: false };
    }
    if (t.k === 'p' && t.v === '(') {
      const close = match[i] ?? -1;
      if (close < 0) return null;
      const inner = evalExpr(i + 1, close, depth + 1);
      if (inner && inner.complete && inner.end === close) return { v: inner.v, decoded: inner.decoded || inner.pieces.length > 1, end: close + 1, partial: false, exact: inner.exact };
      return null;
    }
    if (t.k === 'p' && t.v === '[') {
      const close = match[i] ?? -1;
      if (close < 0) return null;
      const items: string[] = [];
      let itemsExact = true;
      let j = i + 1;
      while (j < close) {
        const item = tk(j);
        if (!isStr(item)) return null;
        // Every item read is charged, so no number of references to one array adds up to a large walk.
        if (!foldOk(1)) return null;
        items.push(item.v);
        itemsExact = itemsExact && tokenExact(item);
        j += 1;
        if (j < close) { if (!isP(j, ',')) return null; j += 1; }
      }
      let end = close + 1;
      let list = items;
      if (isP(end, '.') && isId(end + 1, 'reverse') && isP(end + 2, '(') && isP(end + 3, ')')) { list = [...list].reverse(); end += 4; }
      if (isP(end, '.') && isId(end + 1, 'join') && isP(end + 2, '(')) {
        const sepTok = tk(end + 3);
        const sep = isP(end + 3, ')') ? ',' : isStr(sepTok) && isP(end + 4, ')') ? sepTok.v : null;
        if (sep === null) return null;
        // The joined length is worked out first, from the parts, and the string is built only when it fits:
        // an array of many items with a long separator would otherwise be allocated before it was refused.
        let length = sep.length * Math.max(0, list.length - 1);
        for (const item of list) { length += item.length; if (length > MAX_FOLD) break; }
        if (!foldOk(length)) return null;
        return { v: list.join(sep), decoded: true, end: end + (isP(end + 3, ')') ? 4 : 5), partial: false, exact: itemsExact && (isP(end + 3, ')') || (isStr(sepTok) && tokenExact(sepTok))) };
      }
      return null;
    }
    if (t.k === 'id') {
      // String.fromCharCode(104, 116, ...)
      if (t.v === 'String' && isP(i + 1, '.') && isId(i + 2, 'fromCharCode') && isP(i + 3, '(')) {
        const close = match[i + 3] ?? -1;
        if (close < 0) return null;
        // The result is at most two UTF-16 units per code; that bound is charged before anything is built.
        if (!foldOk(Math.max(0, close - i - 4) * 2)) return null;
        let out = '';
        let exactCodes = true;
        let j = i + 4;
        while (j < close) {
          const num = tk(j);
          if (!num || num.k !== 'num') return null;
          const code = Number(num.v.replace(/_/g, ''));
          if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return null;
          // A legacy octal literal (`017`) means something else in sloppy code than Number() reads, so it is not exact.
          if (/^0[0-9]/.test(num.v)) exactCodes = false;
          // The real function: the engine's own conversion (ToUint16) applies, not a code-point reading.
          out += String.fromCharCode(code);
          j += 1;
          if (j < close) { if (!isP(j, ',')) return null; j += 1; }
        }
        return { v: out, decoded: true, end: close + 1, partial: false, exact: exactCodes };
      }
      if ((t.v === 'atob' || t.v === 'unescape' || t.v === 'decodeURIComponent') && isP(i + 1, '(')) {
        const arg = tk(i + 2);
        if (isStr(arg) && isP(i + 3, ')')) {
          // The value is the engine's own result where one exists. A reading only this scanner makes (a lenient base64,
          // for evidence) is kept for the host check but is never exact.
          let d: string | null;
          let sameAsEngine = tokenExact(arg);
          if (t.v === 'atob') {
            const real = engineAtob(arg.v);
            if (real !== null) d = real;
            else { d = b64decode(arg.v); sameAsEngine = false; }
          } else if (t.v === 'unescape') {
            d = jsUnescape(arg.v);
          } else {
            d = percentDecode(arg.v);
          }
          if (d !== null) return { v: d, decoded: true, end: i + 4, partial: false, exact: sameAsEngine };
        }
        return null;
      }
      if (!isP(i + 1, '(') && !isP(i + 1, '.') && !isP(i + 1, '[')) {
        const c = consts.get(t.v);
        if (c) return { v: c.v, decoded: c.decoded || c.pieces.length > 1, end: i + 1, partial: false, viaConst: true };
        // A name declared or assigned more than once has no one value: it is never returned as one (destAt lists
        // every candidate it could hold).
      }
    }
    return null;
  }

  // piece (+ piece)*, as far as the tokens are literal.
  function evalExpr(lo: number, hi: number, depth: number): StrExpr | null {
    const first = evalPiece(lo, hi, depth);
    if (!first) return null;
    let v = first.v;
    let decoded = first.decoded;
    let viaConst = first.viaConst === true;
    let exact = first.exact === true;
    const pieces = [first.v];
    let j = first.end;
    if (first.partial) return { v, pieces, decoded, end: j, complete: false, viaConst, exact: false };
    while (j < hi && isP(j, '+')) {
      const next = evalPiece(j + 1, hi, depth);
      if (!next) return { v, pieces, decoded, end: j, complete: false, viaConst, exact: false };
      if (!foldOk(v.length + next.v.length)) return { v, pieces, decoded, end: j, complete: false, viaConst, exact: false };
      v += next.v;
      decoded = decoded || next.decoded;
      viaConst = viaConst || next.viaConst === true;
      exact = exact && next.exact === true;
      if (pieces.length < 16) pieces.push(next.v);
      j = next.end;
      if (next.partial) return { v, pieces, decoded, end: j, complete: false, viaConst, exact: false };
    }
    return { v, pieces, decoded, end: j, complete: j >= hi, viaConst, exact: exact && j >= hi };
  }

  // A candidate value for a name, judged once (its address read here, charged to the fold budget).
  const addCandidate = (name: string, r: StrExpr | null): boolean => {
    if (!r || !foldOk(r.v.length + 16)) return false;
    const list = candidates.get(name) ?? [];
    // An address with data after a literal prefix still names the host its prefix does.
    if (list.length < 8) list.push({ v: r.v, pieces: r.pieces, decoded: r.decoded, dest: classifyUrlText(r.v, !r.complete) });
    else foldExceeded = true;
    candidates.set(name, list);
    return r.complete;
  };
  // Constants: `const NAME = <string expression>`.
  for (let i = 0; i + 3 < n; i += 1) {
    const t = toks[i];
    if (!t || t.k !== 'id' || (t.v !== 'const' && t.v !== 'let' && t.v !== 'var')) continue;
    const name = tk(i + 1);
    if (!name || name.k !== 'id' || !isP(i + 2, '=')) continue;
    const r = evalExpr(i + 3, argEnd(i + 3), 0);
    const ok = addCandidate(name.v, r);
    // A name declared more than once (in another function, or again later) can't be resolved to one value.
    if (consts.has(name.v) || ambiguousNames.has(name.v) || !ok || !r) { consts.delete(name.v); ambiguousNames.add(name.v); continue; }
    consts.set(name.v, { v: r.v, pieces: r.pieces, decoded: r.decoded });
  }
  // ...and one that is assigned again anywhere is not a constant; what it is assigned is one more candidate.
  for (let i = 1; i + 2 < n; i += 1) {
    const t = toks[i];
    const nx = toks[i + 1];
    const pv = toks[i - 1];
    if (!t || t.k !== 'id' || !nx || nx.k !== 'p' || !ASSIGN_OPS.has(nx.v)) continue;
    if (pv && ((pv.k === 'id' && (pv.v === 'const' || pv.v === 'let' || pv.v === 'var')) || (pv.k === 'p' && (pv.v === '.' || pv.v === '?.')))) continue;
    consts.delete(t.v);
    ambiguousNames.add(t.v);
    addCandidate(t.v, evalExpr(i + 2, argEnd(i + 2), 0));
  }

  function parseChain(i: number): Chain {
    const first = tk(i);
    const raw = [first?.v ?? ''];
    let obf = false;
    let dyn = false;
    let j = i + 1;
    let guard = 0;
    while (j < n && guard < 64) {
      guard += 1;
      if ((isP(j, '.') || isP(j, '?.')) && tk(j + 1)?.k === 'id') {
        raw.push(tk(j + 1)?.v ?? '');
        j += 2;
        continue;
      }
      if (isP(j, '?.') && isP(j + 1, '[')) j += 1;
      if (isP(j, '[')) {
        const close = match[j] ?? -1;
        if (close < 0) break;
        const r = evalExpr(j + 1, close, 0);
        if (r && r.complete && r.end === close) {
          raw.push(r.v);
          const lit = tk(j + 1);
          if (r.pieces.length > 1 || r.decoded || (lit !== undefined && (lit.esc ?? 0) > 0)) obf = true;
        } else {
          raw.push('[?]');
          dyn = true;
        }
        j = close + 1;
        continue;
      }
      break;
    }
    if (guard >= 64) add('unscanned-source', first?.s ?? 0, first?.e ?? 0, 'a property chain over 64 steps long was read only in part');
    const segs = [...raw];
    while (segs.length > 1 && GLOBAL_ALIASES.has(segs[0] ?? '')) segs.shift();
    return { segs, raw, end: j, obf, dyn };
  }

  // Every address a name in [lo, hi) could hold, when it is declared or assigned more than once (or assigned
  // and never declared): each is a possible destination, judged on its own, and the destination itself is
  // dynamic. Charged to the fold budget, so many references to many candidates can't make the scan quadratic.
  function candidateAlts(lo: number, hi: number): DestInfo[] {
    const out: DestInfo[] = [];
    for (let j = lo; j < hi; j += 1) {
      foldWork += 1;
      if (foldWork > MAX_FOLD_WORK) { foldExceeded = true; break; }
      const t = toks[j];
      if (!t || t.k !== 'id' || consts.has(t.v)) continue;
      if (isP(j - 1, '.') || isP(j - 1, '?.')) continue;
      const list = candidates.get(t.v);
      if (!list) continue;
      foldWork += 1 + list.length;
      if (foldWork > MAX_FOLD_WORK) { foldExceeded = true; break; }
      for (const c of list) {
        if (c.dest.t === 'host' || c.dest.t === 'unknown') out.push({ dest: c.dest, viaData: false, obf: c.decoded || c.pieces.length > 1 });
      }
      if (out.length > 32) break;
    }
    return out;
  }

  // What an api.fetch call's own options object (a literal) says that bears on a placed-secret request: its top-level
  // `secrets` key, and the names of the headers it sets. Each is read as far as it is literal and says when it isn't:
  //   names:   the keys when `secrets` is an array literal of string literals (an empty literal is `[]`);
  //            null when it is anything else (a variable, shorthand, a spread, non-string items);
  //   headers: the literal `headers` object as plain data (a string, number, boolean or null per property, in the
  //            order written), `{}` when absent; null when it can't be read as literal data: a variable, shorthand
  //            (`{ headers }`), a spread, a computed key, or a value that is not a plain literal. The caller turns it
  //            into what a handler can send with the product's own `handlerFetchInit`.
  function optionsSecrets(argLo: number): { names: string[] | null; headers: Record<string, string | number | boolean | null> | null } | undefined {
    const first = argEnd(argLo);
    if (!isP(first, ',') || !isP(first + 1, '{')) return undefined;
    const open = first + 1;
    const close = match[open] ?? -1;
    if (close < 0) return undefined;
    let found = false;
    let names: string[] | null = null;
    let headers: Record<string, string | number | boolean | null> | null = {};
    let spread = false;
    let j = open + 1;
    while (j < close) {
      foldWork += 1;
      if (foldWork > MAX_FOLD_WORK) { foldExceeded = true; break; }
      if (isP(j, '...')) { spread = true; j = argEnd(j + 1) + 1; continue; }
      const t = tk(j);
      const keyed = t !== undefined && (t.k === 'id' || t.k === 'str');
      if (keyed && t.v === 'secrets') {
        found = true;
        if (isP(j + 1, ':')) {
          const end = argEnd(j + 2);
          names = null;
          if (isP(j + 2, '[') && (match[j + 2] ?? -1) === end - 1) {
            const list: string[] = [];
            let ok = true;
            for (let k = j + 3; k < end - 1; k += 2) {
              const item = tk(k);
              if (!isStr(item) || (k + 1 < end - 1 && !isP(k + 1, ','))) { ok = false; break; }
              list.push(item.v);
            }
            if (ok) names = list;
          }
          j = end + 1;
        } else {
          j += 2; // shorthand `{ secrets }`: a variable
        }
        continue;
      }
      if (keyed && t.v === 'headers') {
        if (!isP(j + 1, ':')) { headers = null; j += 2; continue; } // shorthand `{ headers }`: a variable
        const end = argEnd(j + 2);
        if (isP(j + 2, '{') && (match[j + 2] ?? -1) === end - 1) {
          const hdrs: Record<string, string | number | boolean | null> = {};
          let ok = true;
          let k = j + 3;
          while (k < end - 1) {
            const key = tk(k);
            if (isP(k, '...') || !key || !(key.k === 'id' || key.k === 'str') || !isP(k + 1, ':')) { ok = false; break; }
            const valEnd = argEnd(k + 2);
            const val = tk(k + 2);
            if (valEnd === k + 3 && val && (val.k === 'str' || (val.k === 'tpl' && val.tpl === 'full'))) hdrs[key.v] = val.v;
            else if (valEnd === k + 3 && val && val.k === 'num') hdrs[key.v] = Number(val.v.replace(/_/g, ''));
            else if (valEnd === k + 3 && val && val.k === 'id' && (val.v === 'true' || val.v === 'false')) hdrs[key.v] = val.v === 'true';
            else if (valEnd === k + 3 && val && val.k === 'id' && val.v === 'null') hdrs[key.v] = null;
            else { ok = false; break; }
            k = valEnd + 1;
          }
          headers = ok ? hdrs : null;
        } else headers = null;
        j = end + 1;
        continue;
      }
      j = (isP(j + 1, ':') ? argEnd(j + 2) : argEnd(j)) + 1;
    }
    if (!found) return undefined;
    // A spread can add or replace either one.
    if (spread) return { names: null, headers: null };
    return { names, headers };
  }

  // The value of the expression starting at `lo` when it is one complete string read in full (never a constant, a
  // prefix, or a cut token), else undefined.
  function exactValueAt(lo: number): string | undefined {
    const r = evalExpr(lo, argEnd(lo), 0);
    return r && r.complete && r.exact && !r.viaConst ? r.v : undefined;
  }

  // Nested `new URL(new URL(...))` and `Request` expressions descend through destAt; the descent is bounded, and past
  // the bound the destination is unknown and the scan says so.
  let destDepth = 0;
  function destAt(lo: number): DestInfo {
    if (destDepth >= 16) {
      add('review-limit-exceeded', toks[lo]?.s ?? 0, toks[lo]?.e ?? 0, 'an address nested more than 16 levels deep was not read');
      return { dest: { t: 'unknown', why: 'an address nested too deeply to read' }, viaData: false, obf: false };
    }
    destDepth += 1;
    try {
      return destAtInner(lo);
    } finally {
      destDepth -= 1;
    }
  }

  function destAtInner(lo: number): DestInfo {
    const hi = argEnd(lo);
    if (lo >= hi) return { dest: { t: 'none' }, viaData: false, obf: false };
    const t0 = tk(lo);
    // `new URL(input, base)` and `URL.parse(input, base)`: an absolute input names its own host; a relative one is
    // resolved against the base, which must be readable; anything that can't be established stays unknown. `new
    // Request(url, init)` takes options, not a base, as its second argument.
    if (t0 && t0.k === 'id' && t0.v === 'new' && isId(lo + 1, 'Request') && isP(lo + 2, '(')) { const { url: _drop, ...rest } = destAt(lo + 3); return rest; }
    const urlOpen = t0 && t0.k === 'id' && t0.v === 'new' && isId(lo + 1, 'URL') && isP(lo + 2, '(') ? lo + 2
      : t0 && t0.k === 'id' && t0.v === 'URL' && isP(lo + 1, '.') && isId(lo + 2, 'parse') && isP(lo + 3, '(') ? lo + 3 : -1;
    if (urlOpen >= 0) {
      // Nothing of an input's or a base's own `url` is forwarded: a URL built from them is a different string.
      const bare = (i: DestInfo): DestInfo => { const { url: _drop, secrets: _s, args: _a, ...rest } = i; return rest; };
      const close = match[urlOpen] ?? -1;
      const firstEnd = argEnd(urlOpen + 1);
      const hasBase = isP(firstEnd, ',') && close > firstEnd + 1;
      // Both parts one complete literal: resolve them with the URL algorithm. The result is the input against the
      // base (the base's own query and fragment are dropped, an absolute input ignores the base, `..` is applied), and
      // it is a whole address only when it is taken as `.href` or `.toString()`.
      const inLit = exactValueAt(urlOpen + 1);
      const baseLit = hasBase ? exactValueAt(firstEnd + 1) : undefined;
      // The modelled call has exactly one argument, or two (a trailing comma allowed): a third is another call.
      const baseEnd = hasBase ? argEnd(firstEnd + 1) : firstEnd;
      const shapeOk = baseEnd === close || (isP(baseEnd, ',') && baseEnd + 1 === close);
      if (shapeOk && inLit !== undefined && (!hasBase || baseLit !== undefined)) {
        let href: string;
        try { href = hasBase ? new URL(inLit, baseLit).href : new URL(inLit).href; } catch { href = ''; }
        if (href === '') return { dest: { t: 'unknown', why: 'a URL the parser refuses' }, viaData: false, obf: false };
        const info: DestInfo = { dest: classifyUrlText(href, false), viaData: false, obf: false };
        const after = close + 1;
        const asHref = (isP(after, '.') && isId(after + 1, 'href') && argEnd(lo) === after + 2)
          || (isP(after, '.') && isId(after + 1, 'toString') && isP(after + 2, '(') && isP(after + 3, ')') && argEnd(lo) === after + 4);
        return asHref ? { ...info, url: established(href) } : info;
      }
      const inner = bare(destAt(urlOpen + 1));
      if (inner.dest.t === 'host') return inner;
      if (inner.dest.t !== 'relative' && inner.dest.t !== 'unknown') return inner;
      if (inner.dest.t === 'unknown') {
        // A computed input may be absolute (anywhere) or a path on the base: the destination is dynamic, and the
        // base's host is one place it can go.
        const baseInfo = hasBase ? bare(destAt(firstEnd + 1)) : null;
        return baseInfo && baseInfo.dest.t === 'host' ? { ...inner, alts: [...(inner.alts ?? []), baseInfo] } : inner;
      }
      if (!hasBase) return { dest: { t: 'unknown', why: 'a URL with no base' }, viaData: inner.viaData, obf: inner.obf };
      const base = bare(destAt(firstEnd + 1));
      if (base.dest.t === 'host' || base.dest.t === 'unknown') return { ...base, viaData: base.viaData || inner.viaData, obf: base.obf || inner.obf };
      if (base.dest.t === 'relative') return { dest: { t: 'relative' }, viaData: inner.viaData, obf: false };
      return { dest: { t: 'unknown', why: 'a base that is not an address' }, viaData: inner.viaData, obf: false };
    }
    if (t0 && t0.k === 'id') {
      const ch = parseChain(lo);
      const segs = ch.segs;
      // `document.baseURI` is deliberately not here: a page's <base href> can move it to another host.
      const own = segs[0] === 'location' || (segs[0] === 'document' && segs[1] === 'location');
      if (own) {
        const last = segs[segs.length - 1] ?? '';
        // The origin, host and protocol end where the host does: whatever is appended can extend the host
        // (origin + ".evil.com"), so only a path that starts with a slash (or ? or #) keeps it the page's own.
        const hostEnd = last === 'origin' || last === 'host' || last === 'hostname' || last === 'protocol';
        if (ch.end < hi && hostEnd) {
          const lit = isP(ch.end, '+') ? tk(ch.end + 1) : undefined;
          const ok = lit !== undefined && (lit.k === 'str' || (lit.k === 'tpl' && lit.tpl === 'full' || lit.tpl === 'head')) && /^[/?#]/.test(lit.v) && !lit.v.startsWith('//');
          if (!ok) return { dest: { t: 'unknown', why: 'a host with something appended' }, viaData: true, obf: false };
        }
        return { dest: { t: 'relative' }, viaData: ch.end < hi, obf: false };
      }
    }
    const alts = candidateAlts(lo, hi);
    const r = evalExpr(lo, hi, 0);
    if (r) {
      let dest = classifyUrlText(r.v, !r.complete);
      // A constant can be shadowed by a parameter or a block binding of the same name the scan doesn't track, so a
      // constant is only ever used to find a host, never to call an address local.
      if (r.viaConst && dest.t === 'relative') dest = { t: 'unknown', why: 'a constant that may be shadowed' };
      const hostSplit = dest.t === 'host' && !r.pieces.some((p) => p.toLowerCase().includes(dest.host));
      return { dest, viaData: !r.complete, obf: r.decoded || (r.pieces.length > 1 && hostSplit), ...(alts.length ? { alts } : {}), ...(r.complete && r.exact && !r.viaConst && alts.length === 0 ? { url: established(r.v) } : {}) };
    }
    return { dest: { t: 'unknown', why: 'a run-time value' }, viaData: false, obf: false, ...(alts.length ? { alts } : {}) };
  }

  const addDoor = (kind: DoorKind, s: number, e: number, info: DestInfo): void => {
    doors.push({ kind, s, e, dest: info.dest, viaData: info.viaData, obf: info.obf, ...(info.url !== undefined ? { literalUrl: info.url } : {}), ...(info.secrets ? { secrets: info.secrets } : {}), ...(info.args ? { args: info.args } : {}) });
    for (const alt of info.alts ?? []) doors.push({ kind, s, e, dest: alt.dest, viaData: alt.viaData, obf: alt.obf });
  };

  // --- source-level checks (not tied to a token) ---
  let firstBidi = -1;
  let firstInvisible = -1;
  for (let i = 0; i < src.length; i += 1) {
    const c = src.charCodeAt(i);
    if (c < 0x80) continue;
    if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0x200e || c === 0x200f || c === 0x061c) {
      if (firstBidi < 0) firstBidi = i;
    } else if ((c >= 0x200b && c <= 0x200d) || (c >= 0x2060 && c <= 0x2064) || (c === 0xfeff && i > 0) || c === 0x00ad || c === 0x180e || c === 0x034f) {
      if (firstInvisible < 0) firstInvisible = i;
    }
  }
  if (firstBidi >= 0) add('bidi-control-chars', firstBidi, firstBidi + 1, 'contains bidirectional control characters, which can make code read differently from how it runs');
  if (firstInvisible >= 0) add('invisible-chars', firstInvisible, firstInvisible + 1, 'contains zero-width or invisible characters');
  for (const amb of lx.ambiguities.slice(0, 20)) add('ambiguous-regex', amb.at, amb.at + 1, `${amb.why}, so code after it may be hidden from the review`);
  if (lx.truncated) add('unscanned-source', lx.stoppedAt, Math.min(src.length, lx.stoppedAt + 40), 'source is too large or too deeply nested to read in full, so the rest was not reviewed');

  const starts = lineStarts(src);
  // Minified or packed code is hard to read however it is padded: measure the
  // code itself on each line (token text, with comments, blanks and long
  // string literals such as base64 left out).
  {
    const perLine = new Map<number, number>();
    let worst = 0;
    for (const t of toks) {
      if ((t.k === 'str' || t.k === 'tpl') && (t.len ?? 0) > 200) continue;
      const line = lineCol(starts, t.s).line;
      const total = (perLine.get(line) ?? 0) + (t.e - t.s);
      perLine.set(line, total);
      if (total > worst) worst = total;
    }
    // Packed code wrapped under the line limit is still packed: judge the file's
    // code lines together as well as its worst one.
    let dense = 0;
    let sum = 0;
    for (const total of perLine.values()) {
      sum += total;
      if (total > 300) dense++;
    }
    const lines = perLine.size;
    const wrapped = lines > 0 && (sum / lines > 400 || (dense >= 3 && dense / lines > 0.5));
    if (worst > 1000 || wrapped) add('minified-source', 0, Math.min(src.length, 60), 'source is minified or packed, which a reviewer cannot read');
  }

  for (const c of lx.comments) {
    const text = src.slice(c.s, Math.min(c.e, c.s + 400)).toLowerCase();
    if (text.includes('sourceurl=') || text.includes('sourcemappingurl=')) {
      add('source-pragma', c.s, Math.min(c.e, c.s + 80), 'carries a sourceURL or sourceMappingURL pragma, which renames the code in developer tools');
    }
  }

  // Code pushed off-screen: a long run of blanks with code after it.
  {
    let run = 0;
    let hits = 0;
    for (let i = 0; i < src.length && hits < 20; i += 1) {
      const c = src.charCodeAt(i);
      if (c === 32 || c === 9) { run += 1; continue; }
      if (run >= 80 && c !== 10 && c !== 13) {
        hits += 1;
        // inside a comment?
        let inComment = false;
        for (const cm of lx.comments) {
          if (cm.s <= i && i < cm.e) { inComment = true; break; }
          if (cm.s > i) break;
        }
        if (!inComment) add('hidden-offscreen-code', i, Math.min(src.length, i + 40), 'has code after a long run of blanks on one line, past where an editor shows it');
      }
      run = 0;
    }
  }

  // --- literal tokens ---
  const obfIds = new Set<string>();
  for (let i = 0; i < n; i += 1) {
    const t = toks[i];
    if (!t) continue;
    if (t.k === 'id') {
      if (t.v.startsWith('_0x') && t.v.length >= 6) { obfIds.add(t.v); if (obfIds.size === 3) add('obfuscator-identifiers', t.s, t.e, 'uses identifiers in the style of a JavaScript obfuscator'); }
      for (let k = 0; k < t.v.length; k += 1) {
        if (!ascii(t.v.charCodeAt(k))) { add('non-ascii-identifier', t.s, t.e, 'has an identifier with non-ASCII characters, which can pass for a different name'); break; }
      }
      continue;
    }
    if (t.k === 'p' && t.v === '\\') add('identifier-escape', t.s, t.e + 1, 'writes an identifier with an escape sequence');
    if (t.k !== 'str' && t.k !== 'tpl') continue;
    const v = t.v;
    const len = t.len ?? v.length;
    const dataUri = cleanDataUri(src, t);
    if (len > v.length && !dataUri) {
      add('unscanned-source', t.s, Math.min(t.e, t.s + 60), `a string literal over ${MAX_STR_VALUE} characters was read only in part`);
    }
    if ((t.esc ?? 0) >= 3 && (t.esc ?? 0) * 3 > len) add('escaped-string', t.s, t.e, 'spells a string out in escape sequences');
    if (len > 20000) add('packed-literal', t.s, Math.min(t.e, t.s + 60), 'has a very long string literal');
    else if (len >= 256 && v.length >= 256 && !dataUri) {
      let dense = true;
      const limit = Math.min(v.length, 1024);
      for (let k = 0; k < limit; k += 1) {
        const c = v.charCodeAt(k);
        const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 43 || c === 47 || c === 61 || c === 45 || c === 95;
        if (!ok) { dense = false; break; }
      }
      if (dense) add('packed-literal', t.s, Math.min(t.e, t.s + 60), 'has a long encoded-looking string literal');
    }
    for (const host of extractHosts(v)) literalHosts.push({ host, s: t.s });
    const low = v.length > 4096 ? v.slice(0, 4096).toLowerCase() : v.toLowerCase();
    if (v.length <= 512 && (low.includes('pass') || low.includes('cc-') || low.includes('one-time') || low.includes('cardnumber') || low.includes('securitycode'))) {
      const squashed = low.replace(/\s+/g, '');
      for (const needle of CREDENTIAL_NEEDLES) {
        if (squashed.includes(needle)) { add('credential-field-literal', t.s, t.e, `names a credential field (${needle})`); break; }
      }
      if ((squashed === 'password' || squashed === 'passwd') && t.k === 'str') add('credential-field-literal', t.s, t.e, 'names a credential field (password)');
    }
    if (stripControl(low.slice(0, 40)).startsWith('javascript:')) add('javascript-url', t.s, t.e, 'builds a javascript: URL');
    if (low.includes('<')) scanHtml(low, t.s, t.e);
  }

  function scanHtml(low: string, s: number, e: number): void {
    const facts = htmlFacts(low);
    if (facts.active) add('html-injection-active', s, e, `writes HTML containing ${facts.active}`);
    if (facts.refreshes.length > 0) add('meta-refresh', s, e, 'writes HTML that declares an automatic navigation (a meta refresh)');
    for (const dest of facts.resources) doors.push({ kind: 'html-resource', s, e, dest, viaData: false, obf: false });
  }

  // HTML sinks and inline handler attributes: markup with on*= runs in the page's own scripts.
  // `end` is the index just past the member name; returns whether it found one.
  function checkSinks(last: string, base: string, isCall: boolean, isAssign: boolean, end: number, spanS: number, spanE: number): boolean {
    let found = false;
    const argLo = end + 1;
    const arg0 = isCall ? tk(argLo) : undefined;
    const hit = (id: string, message: string): void => { found = true; add(id, spanS, spanE, message); };
    const segs = [base];

      let sinkLo = -1;
      if (isAssign && (last === 'innerHTML' || last === 'outerHTML' || last === 'srcdoc')) sinkLo = end + 1;
      else if (isCall && last === 'insertAdjacentHTML') sinkLo = argEnd(argLo) + 1;
      else if (isCall && ((segs[0] === 'document' && (last === 'write' || last === 'writeln')) || last === 'createContextualFragment' || last === 'setHTMLUnsafe' || last === 'parseFromString')) {
        sinkLo = last === 'parseFromString' ? argLo : argLo;
      }
      if (sinkLo >= 0) {
        const sinkHi = argEnd(sinkLo);
        const r = evalExpr(sinkLo, sinkHi, 0);
        let text = r ? r.v : '';
        if (!r || !r.complete) {
          if (sinkHi - sinkLo > 400) add('review-limit-exceeded', spanS, spanE, 'markup assembled from more than 400 pieces was read only in part');
          for (let j = sinkLo; j < sinkHi && j < sinkLo + 400; j += 1) {
            foldWork += 1;
            const lt = toks[j];
            if (lt && (lt.k === 'str' || lt.k === 'tpl')) text += ` ${lt.v}`;
          }
        }
        const active = htmlFacts(text.toLowerCase()).active;
        if (active === 'an inline event handler') add('inline-handler-markup', spanS, spanE, `writes markup with an inline event handler (${last}), which runs in the page's own scripts with the page's network. The world policy for a trusted import is documented not to cover this route.`);
        else if (active) add('html-injection-active', spanS, spanE, `writes HTML containing ${active}`);
        else if (sinkLo < sinkHi && !(r && r.complete)) add('html-sink-dynamic', spanS, spanE, `writes markup built at run time (${last})`);
      }
      if (isCall && last === 'setAttribute' && isStr(arg0)) {
        const nm = evalExpr(argLo, argEnd(argLo), 0);
        const attrName = (nm ? nm.v : arg0.v).toLowerCase();
        if (attrName.length > 2 && attrName.startsWith('on')) hit('inline-handler-attr', `sets an inline event handler attribute (${attrName}) from a string, which runs in the page's own scripts. The world policy for a trusted import is documented not to cover this route.`);
      }
      if (isAssign && last.length > 2 && last.startsWith('on') && (base === '' || last !== base)) {
        const rhs = tk(end + 1);
        if (rhs && (rhs.k === 'str' || rhs.k === 'tpl')) hit('inline-handler-attr', `assigns a string to ${last}, which runs as page script. The world policy for a trusted import is documented not to cover this route.`);
      }
        return found;
  }

  // --- chains ---
  for (let i = 0; i < n; i += 1) {
    const t = toks[i];
    if (!t || t.k !== 'id') continue;
    const prev = tk(i - 1);
    if (prev && prev.k === 'p' && (prev.v === '.' || prev.v === '?.')) continue;
    const ch = parseChain(i);
    const segs = ch.segs;
    const name = segs.join('.');
    const end = ch.end;
    const next = tk(end);
    const isNew = prev !== undefined && prev.k === 'id' && prev.v === 'new';
    const isCall = next !== undefined && next.k === 'p' && next.v === '(';
    const isAssign = next !== undefined && next.k === 'p' && ASSIGN_OPS.has(next.v);
    // Only a plain `=` writes without reading: `+=`, `||=` and the rest read the value first.
    const isPlainAssign = isAssign && next.v === '=';
    const afterTypeof = prev !== undefined && prev.k === 'id' && prev.v === 'typeof';
    const spanS = t.s;
    const spanE = tk(end - 1)?.e ?? t.e;
    const last = segs[segs.length - 1] ?? '';
    let fired = false;
    const hit = (id: string, message: string): void => { fired = true; add(id, spanS, spanE, message); };
    const argLo = end + 1; // first token of the first argument when isCall
    const arg0 = isCall ? tk(argLo) : undefined;

    if (ch.raw.length > 1 && ch.raw[1] === '[?]' && (GLOBAL_ALIASES.has(ch.raw[0] ?? '') || ch.raw[0] === 'document' || ch.raw[0] === 'navigator')) {
      add('dynamic-global-access', spanS, spanE, `reaches a global by a computed name (${ch.raw[0]}[...])`);
    }
    if (segs[0] === 'api' && segs.length >= 2 && segs[1] !== '[?]') surfaces.add(segs[1] ?? '');

    // credential and secret reads
    if ((segs[0] === 'document' && segs[1] === 'cookie' && !isPlainAssign) || segs[0] === 'cookieStore') hit('cookie-read', 'reads cookies');
    if (segs[0] === 'localStorage' || segs[0] === 'sessionStorage') {
      const sub = segs[1];
      if (segs.length === 1 && !afterTypeof) hit('storage-sweep', `reads all of ${segs[0]} at once`);
      else if (sub === 'key' || sub === 'length') hit('storage-sweep', `walks ${segs[0]}'s keys`);
      else if (sub === 'getItem') {
        const keyTok = arg0;
        const keyLow = isStr(keyTok) ? keyTok.v.toLowerCase() : '';
        if (SECRET_KEY.some((w) => keyLow.includes(w))) hit('storage-secret-key-read', `reads ${segs[0]}.${keyTok?.v ?? ''}, which looks like a credential`);
        else hit('storage-read', `reads page storage (${segs[0]}.getItem)`);
      } else if (sub === '[?]') hit('storage-read', `reads page storage by a computed key (${segs[0]}[...])`);
    }
    if ((segs[0] === 'Object' && isCall && ['keys', 'entries', 'values', 'getOwnPropertyNames', 'assign'].includes(segs[1] ?? ''))
      || (segs[0] === 'JSON' && segs[1] === 'stringify' && isCall)) {
      const a = tk(argLo);
      if (a && a.k === 'id' && (a.v === 'localStorage' || a.v === 'sessionStorage' || (GLOBAL_ALIASES.has(a.v) && (tk(argLo + 2)?.v === 'localStorage' || tk(argLo + 2)?.v === 'sessionStorage')))) {
        hit('storage-sweep', `copies all of ${a.v === 'localStorage' || a.v === 'sessionStorage' ? a.v : 'page storage'}`);
      }
    }
    if (segs[0] === 'indexedDB' || segs[0] === 'webkitIndexedDB') hit('indexeddb-access', 'opens the page\'s IndexedDB');
    if (segs[0] === 'navigator' && segs[1] === 'clipboard' && (segs[2] === 'readText' || segs[2] === 'read')) hit('clipboard-read', 'reads the clipboard');
    if (segs[0] === 'document' && segs[1] === 'execCommand' && isStr(arg0) && arg0.v.toLowerCase() === 'paste') hit('clipboard-read', 'reads the clipboard (execCommand paste)');
    if ((segs[0] === 'navigator' && segs[1] === 'credentials') || ['PasswordCredential', 'FederatedCredential', 'PublicKeyCredential', 'OTPCredential'].includes(segs[0] ?? '')) {
      hit('credentials-api', 'uses the browser credential APIs');
    }

    // listeners
    if (last === 'addEventListener' && isCall && isStr(arg0)) {
      const ev = arg0.v.toLowerCase();
      const base = segs.length === 1 ? 'window' : (ch.raw[0] ?? '');
      const onPage = base === 'document' || GLOBAL_ALIASES.has(base) || (base === 'body' || (ch.raw[1] === 'body'));
      if (KEY_EVENTS.has(ev) && onPage) hit('keystroke-listener', `listens to every ${ev} on the page`);
      else if (ev === 'submit' && (onPage || base !== 'this')) hit('form-submit-intercept', 'intercepts form submission');
      else if (CLIPBOARD_EVENTS.has(ev) && onPage) hit('clipboard-listener', `listens to ${ev} events on the page`);
    }
    if (isAssign && last.startsWith('on') && (segs[0] === 'document' || GLOBAL_ALIASES.has(segs[0] ?? ''))) {
      const ev = last.slice(2);
      if (['keydown', 'keypress', 'keyup', 'beforeinput', 'input'].includes(ev)) hit('keystroke-listener', `listens to every ${ev} on the page`);
      else if (ev === 'submit') hit('form-submit-intercept', 'intercepts form submission');
    }
    if (isAssign && (name === 'fetch' || name === 'XMLHttpRequest' || (segs[0] === 'XMLHttpRequest' && segs[1] === 'prototype'))) {
      hit('network-hook', 'replaces the page\'s own network functions, so it sees their traffic');
    }

    if (checkSinks(last, segs[0] ?? '', isCall, isAssign, end, spanS, spanE)) fired = true;

    // dynamic code
    if (name === 'eval' && !afterTypeof) hit('eval', 'runs a string as code (eval)');
    if (name === 'Function' && (isCall || isNew)) hit('function-constructor', 'builds code from a string (Function)');
    if (last === 'constructor' && isCall && segs.length > 1) hit('function-constructor', 'builds code through a constructor call');
    if (['setTimeout', 'setInterval', 'setImmediate', 'execScript'].includes(name) && isCall) {
      const e0 = evalExpr(argLo, argEnd(argLo), 0);
      if (isStr(arg0) || e0 !== null) hit('string-timer', `${name} given a string to run as code`);
      else if (name !== 'execScript') {
        const delayLo = argEnd(argLo) + 1;
        const delay = tk(delayLo);
        if (delay && delay.k === 'num' && Number(delay.v.replace(/_/g, '')) >= 30000) gates.push({ s: spanS, e: spanE });
      }
    }
    if (last === 'createDataChannel' && isCall) hit('webrtc-channel', 'opens a WebRTC data channel, a direct channel to another host. The world policy for a trusted import is documented not to cover this route.');
    if (segs[0] === 'WebAssembly') hit('webassembly', 'runs WebAssembly, which a reviewer cannot read');
    if (segs[0] === 'document' && (last === 'write' || last === 'writeln') && isCall) hit('document-write', 'writes markup with document.write');
    if (segs[0] === 'document' && (last === 'createElement' || last === 'createElementNS') && isCall) {
      const tagTok = last === 'createElementNS' ? tk(argEnd(argLo) + 1) : arg0;
      const tag = isStr(tagTok) ? tagTok.v.toLowerCase() : '';
      if (tag === 'script') hit('script-element', 'creates a script element');
      else if (tag === 'iframe' || tag === 'frame' || tag === 'object' || tag === 'embed') hit('iframe-element', `creates a ${tag} element, which loads its own page. The world policy for a trusted import is documented not to cover this route.`);
      else if (tag === 'form') hit('form-element', 'creates a form element');
    }
    if (segs[0] === 'navigator' && segs[1] === 'serviceWorker' && segs[2] === 'register') hit('service-worker-register', 'registers a service worker');
    if ((name === 'atob' || name === 'unescape' || name === 'decodeURIComponent') && isCall && isStr(arg0)) {
      const pct = (arg0.v.match(/%/g) ?? []).length;
      if (name === 'atob' || pct >= 3) hit('encoded-literal', `decodes a string literal at run time (${name})`);
    }
    if (name === 'String.fromCharCode' && isCall) {
      const close = match[end] ?? -1;
      if (close > end + 7) hit('encoded-literal', 'assembles a string from character codes');
    }

    // egress doors
    const callName = (last === 'call' || last === 'apply' || last === 'bind') && segs.length > 1 ? segs.slice(0, -1).join('.') : name;
    const viaMethod = callName !== name;
    if (callName === 'fetch' || callName === 'api.fetch' || callName === 'navigator.sendBeacon') {
      const kind: DoorKind = callName === 'fetch' ? 'fetch' : callName === 'api.fetch' ? 'api.fetch' : 'beacon';
      if (isCall && !viaMethod) {
        fired = true;
        const dInfo = destAt(argLo);
        const opt = kind === 'api.fetch' ? optionsSecrets(argLo) : undefined;
        let args: { first?: string; second?: string } | undefined;
        if (kind === 'api.fetch') {
          const a1 = exactValueAt(argLo);
          const e1 = argEnd(argLo);
          const a2 = isP(e1, ',') ? exactValueAt(e1 + 1) : undefined;
          args = { ...(a1 !== undefined ? { first: a1 } : {}), ...(a2 !== undefined ? { second: a2 } : {}) };
        }
        addDoor(kind, spanS, spanE, { ...dInfo, ...(opt ? { secrets: opt } : {}), ...(args ? { args } : {}) });
      } else if (!afterTypeof && !(isP(end, ':')) && !isP(end, '(')) {
        fired = true;
        addDoor(kind, spanS, spanE, { dest: { t: 'unknown', why: 'used through a reference' }, viaData: false, obf: false });
      } else if (viaMethod && isCall) {
        fired = true;
        const indirect = last === 'call' ? destAt(argEnd(argLo) + 1) : { dest: { t: 'unknown', why: 'called indirectly' } as Dest, viaData: false, obf: false };
        addDoor(kind, spanS, spanE, indirect);
      }
    } else if ((name === 'XMLHttpRequest') && (isNew || isCall)) {
      fired = true;
      addDoor('xhr', spanS, spanE, { dest: { t: 'none' }, viaData: false, obf: false });
    } else if (last === 'open' && isCall && segs.length >= 2 && isStr(arg0) && HTTP_METHODS.has(arg0.v.toUpperCase())) {
      fired = true;
      addDoor('xhr', spanS, spanE, destAt(argEnd(argLo) + 1));
    } else if ((name === 'WebSocket' || name === 'EventSource') && (isNew || isCall)) {
      const kind: DoorKind = name === 'WebSocket' ? 'websocket' : 'eventsource';
      fired = true;
      addDoor(kind, spanS, spanE, destAt(argLo));
    } else if ((name === 'Worker' || name === 'SharedWorker') && (isNew || isCall)) {
      hit('worker-created', `starts a ${name}, which has its own network. The world policy for a trusted import is documented not to cover this route.`);
      addDoor('worker', spanS, spanE, destAt(argLo));
    } else if (name === 'Request' && isNew) {
      addDoor('request', spanS, spanE, destAt(argLo));
    } else if (name === 'Audio' && isNew) {
      addDoor('media', spanS, spanE, destAt(argLo));
    } else if (name === 'Image' && isNew) {
      addDoor('image', spanS, spanE, { dest: { t: 'none' }, viaData: false, obf: false });
    } else if (['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport', 'RTCDataChannel'].includes(name)) {
      fired = true;
      addDoor('webrtc', spanS, spanE, { dest: { t: 'unknown', why: 'a peer connection' }, viaData: false, obf: false });
    } else if (name === 'importScripts' && isCall) {
      fired = true;
      addDoor('import', spanS, spanE, destAt(argLo));
    } else if (name === 'import' && isCall) {
      hit('dynamic-import', 'loads a module with import()');
      addDoor('import', spanS, spanE, destAt(argLo));
    } else if (name === 'open' && isCall) {
      addDoor('window-open', spanS, spanE, destAt(argLo));
    } else if ((name === 'location.assign' || name === 'location.replace') && isCall) {
      addDoor('navigation', spanS, spanE, destAt(argLo));
    } else if ((name === 'location.href' || name === 'location') && isAssign) {
      addDoor('navigation', spanS, spanE, destAt(end + 1));
    } else if (last === 'postMessage' && isCall) {
      const second = argEnd(argLo);
      if (isP(second, ',')) {
        const targetTok = tk(second + 1);
        const r = evalExpr(second + 1, argEnd(second + 1), 0);
        if (r && r.complete && r.v === '*') hit('postmessage-wildcard', 'posts a message to any origin (postMessage with *)');
        else if (r && r.complete && classifyUrlText(r.v, false).t === 'host') addDoor('postmessage', spanS, spanE, { dest: classifyUrlText(r.v, false), viaData: false, obf: false });
        else if (targetTok && !(r && r.complete)) {
          const info = destAt(second + 1);
          if (info.dest.t === 'unknown') hit('postmessage-dynamic-target', 'posts a message to a target it computes');
        }
      }
    } else if (isAssign && DOM_URL_ATTRS.has(last)) {
      const info = destAt(end + 1);
      addDoor('dom-src', spanS, spanE, info);
    } else if (isAssign && last === 'href' && segs.length > 1) {
      const info = destAt(end + 1);
      if (info.dest.t === 'host') addDoor('navigation', spanS, spanE, info);
    } else if (last === 'setAttribute' && isCall && isStr(arg0)) {
      const attr = arg0.v.toLowerCase();
      if (DOM_URL_ATTRS.has(attr) || attr === 'href') {
        const info = destAt(argEnd(argLo) + 1);
        if (DOM_URL_ATTRS.has(attr)) addDoor('dom-src', spanS, spanE, info);
        else if (info.dest.t === 'host') addDoor('navigation', spanS, spanE, info);
      }
    }
    if (fired && ch.obf) add('obfuscated-name', spanS, spanE, 'reaches a sensitive name through an assembled or escaped string');
  }

  // Sinks and inline handlers on a call's result: `document.getElementById('x').innerHTML = ...`.
  for (let i = 1; i + 1 < n; i += 1) {
    const dot = toks[i];
    const member = toks[i + 1];
    if (!dot || dot.k !== 'p' || (dot.v !== '.' && dot.v !== '?.') || !member || member.k !== 'id') continue;
    if (!isP(i - 1, ')') && !isP(i - 1, ']')) continue;
    const callAfter = isP(i + 2, '(');
    const afterTok = tk(i + 2);
    const assignAfter = afterTok !== undefined && afterTok.k === 'p' && ASSIGN_OPS.has(afterTok.v);
    if (callAfter || assignAfter) checkSinks(member.v, '', callAfter, assignAfter, i + 2, dot.s, member.e);
  }

  // `new Image().src = ...` and other assignments on a call's result.
  for (let i = 1; i + 2 < n; i += 1) {
    const dot = toks[i];
    const attr = toks[i + 1];
    if (!dot || dot.k !== 'p' || (dot.v !== '.' && dot.v !== '?.') || !attr || attr.k !== 'id' || !(tk(i + 2)?.k === 'p' && ASSIGN_OPS.has(tk(i + 2)?.v ?? ''))) continue;
    if (!isP(i - 1, ')') && !isP(i - 1, ']')) continue;
    if (!DOM_URL_ATTRS.has(attr.v)) continue;
    addDoor('dom-src', dot.s, attr.e, destAt(i + 3));
  }

  // `(() => {}).constructor(code)` and other constructor calls on a call's result.
  for (let i = 1; i + 2 < n; i += 1) {
    const dot = toks[i];
    if (!dot || dot.k !== 'p' || (dot.v !== '.' && dot.v !== '?.') || !isId(i + 1, 'constructor') || !isP(i + 2, '(')) continue;
    if (!isP(i - 1, ')') && !isP(i - 1, ']')) continue;
    add('function-constructor', dot.s, tk(i + 1)?.e ?? dot.e, 'builds code through a constructor call');
  }

  // --- conditions that gate behavior on time, chance or a count ---
  // Gate tokens are marked in one pass and each condition's range is answered from a prefix count, so the work
  // is linear however conditions nest.
  {
    const prefix = new Int32Array(n + 1);
    for (let j = 0; j < n; j += 1) {
      const c = toks[j];
      let gate = false;
      if (c) {
        if (c.k === 'id' && GATE_WORDS.has(c.v)) gate = true;
        else if (c.k === 'id' && c.v === 'Math' && isP(j + 1, '.') && isId(j + 2, 'random')) gate = true;
        else if (c.k === 'id' && c.v === 'now' && isP(j - 1, '.')) gate = true;
        else if (c.k === 'num' && Number(c.v.replace(/_/g, '')) >= 1000 && (isP(j - 1, '>') || isP(j - 1, '>=') || isP(j + 1, '<') || isP(j + 1, '<=') || isP(j - 1, '===') || isP(j - 1, '=='))) gate = true;
      }
      prefix[j + 1] = (prefix[j] ?? 0) + (gate ? 1 : 0);
    }
    for (let i = 0; i < n && gates.length < 20; i += 1) {
      const t = toks[i];
      if (!t || t.k !== 'id' || (t.v !== 'if' && t.v !== 'while') || !isP(i + 1, '(')) continue;
      const close = match[i + 1] ?? -1;
      if (close < 0) continue;
      if ((prefix[close] ?? 0) - (prefix[i + 2] ?? 0) > 0) gates.push({ s: t.s, e: (tk(close)?.e ?? t.e) });
    }
  }

  if (foldExceeded) add('review-limit-exceeded', 0, Math.min(src.length, 40), 'string folding passed its size or work limit, so some addresses and names were not resolved');
  return {
    findings,
    doors,
    literalHosts,
    surfaces: [...surfaces].filter((s) => s.length > 0).sort(),
    gates,
    truncated: lx.truncated,
  };
}
