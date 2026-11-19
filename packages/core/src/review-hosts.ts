// Host handling for the static reviewer (review.ts): which hosts a string
// names, which count as the shim's own, and how a declared `fetch:<host>`
// permission covers one. Everything here is bounded string work with no
// backtracking patterns, because the strings come from hostile source.

import { hostMatches } from './host-match';
import {
  canonicalFetchHost, declaredFetchHosts, fetchPatternOf, fetchPatternsCovering, fetchPermissionProblem, isFetchPermission,
} from './fetch-declaration';
import { asciiLower, decodeEntities, markupCssSources, scanMarkup } from './inject-kinds';

const MULTI_PART_SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'ltd', 'plc', 'sch']);

// Hosting platforms where every tenant is its own site: a wildcard over one of
// these names no single site.
const SHARED_SUFFIXES = new Set([
  'github.io', 'vercel.app', 'netlify.app', 'pages.dev', 'herokuapp.com', 'appspot.com', 'web.app', 'firebaseapp.com',
  'azurewebsites.net', 'workers.dev', 'onrender.com', 'fly.dev', 'glitch.me', 'blogspot.com', 'cloudfront.net',
  'amazonaws.com', 'repl.co', 'surge.sh', 'ngrok.io', 'trycloudflare.com',
]);

// A host's identity everywhere the review reads one is the hostname the URL parser gives it (`readHostAt` below): what
// the broker sees, with brackets for IPv6, punycode for a Unicode name and the dotted form of an IPv4 address.

export function bareHost(host: string): string {
  return host.toLowerCase().replace(/:\d+$/, '').replace(/^\*\./, '');
}

// A `match.hosts` pattern that names one site, or a family under one real
// domain. A wildcard over a bare suffix (`*.com`, `*.co.uk`, `*.github.io`)
// names no site, so it never makes a host first-party.
function patternNamesASite(pattern: string): boolean {
  const body = pattern.startsWith('*.') ? pattern.slice(2) : pattern;
  if (body.includes('*') || body.length === 0) return false;
  if (!pattern.startsWith('*.')) return true;
  const labels = body.split('.');
  if (labels.length < 2) return false;
  if (labels.length === 2 && MULTI_PART_SECOND_LEVEL.has(labels[0] ?? '') && (labels[1]?.length ?? 0) === 2) return false;
  return !SHARED_SUFFIXES.has(body);
}

// Whether `host` (a name, with its port when one was written) is the shim's own site, and in how many of the
// places the code runs. Core carries no Public Suffix List, so it doesn't guess at registrable domains: a host
// is first-party for a context only when that `match.hosts` pattern matches it exactly (`*.example.com` covers its
// subdomains, not the apex), and a pattern that names no single site (`*.com`) makes nothing first-party.
// Code runs in every context its patterns name, so 'all' is first-party for every one of them, 'some' only for
// some (a destination on one of the shim's hosts reached from another), and 'none' for none. Code that runs
// across hosts has no patterns here, so nothing is first-party for it. The report's summary says so
// (`firstPartyBasis`).
export type FirstPartyScope = 'all' | 'some' | 'none';
export function firstPartyScope(host: string, ownHosts: string[]): FirstPartyScope {
  const lower = host.toLowerCase();
  const m = /^(.*):(\d{1,5})$/.exec(lower);
  const hostname = m ? (m[1] ?? '') : lower;
  const port = m ? m[2] : undefined;
  const contexts = [...new Set(ownHosts.map((h) => h.toLowerCase()))];
  if (!hostname || contexts.length === 0) return 'none';
  let hits = 0;
  for (const p of contexts) {
    // A pattern with a port matches exactly that port; one without, any port.
    if (patternNamesASite(p.replace(/:\d+$/, '')) && hostMatches([p], hostname, port)) hits += 1;
  }
  return hits === 0 ? 'none' : hits === contexts.length ? 'all' : 'some';
}

export function isFirstParty(host: string, ownHosts: string[]): boolean {
  return firstPartyScope(host, ownHosts) === 'all';
}

const SCHEMES = ['https://', 'http://', 'wss://', 'ws://', 'ftp://'];

// What follows a scheme (or a leading `//`): the host, with userinfo dropped
// (`https://good.com@evil.com/` reaches evil.com) and the port kept off. Null
// when the text there is not a plausible host. `complete` is false when the
// host runs to the end of the text, so a template might extend it.
// Ports that are the default of one of the schemes a scheme-relative address can inherit.
const AMBIGUOUS_DEFAULT_PORTS = new Set([21, 80, 443]);
export interface HostRead { host: string; complete: boolean; canonical: boolean }
export function readHostAt(text: string, start: number, scheme?: string): HostRead | null {
  let end = start;
  const limit = Math.min(text.length, start + 300);
  while (end < limit) {
    const ch = text[end];
    if (ch === '/' || ch === '?' || ch === '#' || ch === '\\') break;
    end += 1;
  }
  const complete = end < text.length;
  let authority = text.slice(start, end);
  const at = authority.lastIndexOf('@');
  if (at >= 0) authority = authority.slice(at + 1);
  if (authority.length === 0 || authority.length > 300) return null;
  // The authority is not split by hand: the URL parser reads it, with its own rules for brackets, ports, Unicode names,
  // percent-encoding and the decimal, hex and octal forms of an IPv4 address. A name it refuses is not a host.
  // With the destination's own scheme the parser gives the port the product sees (empty for that scheme's default, so
  // `https://h:443/` is `h`, which a pattern `h:443` does not match). Without one (a scheme-relative `//h:443/`) the
  // port is as written, except a number that is some scheme's default: whether it counts depends on the scheme the page
  // supplies, so it is left out, and a pattern with that port does not match (the conservative side).
  const known = scheme !== undefined && /^(?:https?|wss?|ftp)$/.test(scheme);
  let parsed: URL;
  try { parsed = new URL(`${known ? scheme : 'http'}://${authority}/`); } catch { return null; }
  const identity = parsed.hostname;
  if (identity.length === 0 || identity.length > 253 || identity.startsWith('.') || identity.startsWith('-')) return null;
  const writtenPort = /(?:\]|[^:\]]):(\d{1,5})$/.exec(authority)?.[1];
  let port = '';
  if (known) port = parsed.port;
  else if (writtenPort !== undefined && !AMBIGUOUS_DEFAULT_PORTS.has(Number(writtenPort))) port = String(Number(writtenPort));
  // Whether the source already spelled the host as the parser does (lower case, no trailing dot, the same form of
  // the address): core's `canonicalFetchHost` accepts only that spelling.
  const sourceHost = writtenPort !== undefined ? authority.replace(/:\d{1,5}$/, '') : authority;
  const canonical = sourceHost === identity && !identity.endsWith('.');
  return { host: port !== '' ? `${identity}:${port}` : identity, complete, canonical };
}

// asBrowserSees for text that holds addresses somewhere inside it: tabs, newlines
// and carriage returns dropped and backslashes read as slashes, with no trimming.
function asBrowserSeesAll(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.charCodeAt(0);
    if (c === 9 || c === 10 || c === 13) continue;
    out += ch === '\\' ? '/' : ch;
  }
  return out;
}

// Every host a piece of text names with a scheme or a leading `//`, in order.
export function extractHosts(text: string): string[] {
  const out: string[] = [];
  const lower = asBrowserSeesAll(text.length > 65536 ? text.slice(0, 65536) : text);
  // ASCII folding keeps the length, so an offset found in `low` is an offset in `lower`.
  const low = asciiLower(lower);
  let from = 0;
  let guard = 0;
  while (guard < 20000) {
    guard += 1;
    const at = low.indexOf('//', from);
    if (at < 0) break;
    from = at + 2;
    let ok = at === 0;
    if (!ok) {
      for (const scheme of SCHEMES) {
        if (low.startsWith(scheme, at - (scheme.length - 2)) && at - (scheme.length - 2) >= 0) { ok = true; break; }
      }
    }
    if (!ok) continue;
    let j = at + 2;
    while (lower[j] === '/') j += 1;
    const before = /([a-z]+):$/.exec(low.slice(Math.max(0, at - 6), at));
    const r = readHostAt(lower, j, before?.[1]);
    if (r) out.push(r.host);
  }
  // `https:evil.com` has no slashes and still names a host when the base is another scheme.
  for (const scheme of ['https:', 'http:', 'wss:', 'ws:', 'ftp:']) {
    let from2 = 0;
    let guard2 = 0;
    while (guard2 < 2000) {
      guard2 += 1;
      const at = low.indexOf(scheme, from2);
      if (at < 0) break;
      from2 = at + scheme.length;
      if (lower[from2] === '/') continue; // read above
      const r = readHostAt(lower, from2, scheme.slice(0, -1));
      if (r) out.push(r.host);
    }
  }
  return out;
}

// Where a URL-shaped argument leads, as far as its text shows.
export type Dest =
  | { t: 'relative' }
  | { t: 'host'; host: string; canonical: boolean }
  | { t: 'special'; scheme: string } // data:, blob:, javascript:, mailto:, ...
  | { t: 'unknown'; why: string }
  | { t: 'none' };

// What the browser's URL parser sees: tabs and newlines are dropped wherever
// they sit, leading C0 controls and spaces are trimmed, and a backslash counts
// as a slash. Used only to REFUSE: a text that reads as another host after this
// is reported, and nothing is approved because it reads as local.
export function asBrowserSees(text: string): string {
  let out = '';
  let started = false;
  for (const ch of text.length > 4096 ? text.slice(0, 4096) : text) {
    const c = ch.charCodeAt(0);
    if (c === 9 || c === 10 || c === 13) continue;
    if (!started && c <= 0x20) continue;
    started = true;
    out += ch === '\\' ? '/' : ch;
  }
  return out;
}

const SPECIAL_SCHEME_STARTS = ['https:', 'http:', 'wss:', 'ws:', 'ftp:'];

export function classifyUrlText(text: string, prefixOnly: boolean): Dest {
  const t = asBrowserSees(text);
  const lower = asciiLower(t.slice(0, 400));
  // A literal prefix with data after it can still turn into another address: an empty or slash-only prefix, or one
  // that could be the start of a special scheme ("http" + data), says nothing about where it goes. Unknown is never local.
  if (prefixOnly && (lower === '' || lower === '/' || SPECIAL_SCHEME_STARTS.some((scheme) => scheme.startsWith(lower)))) {
    return { t: 'unknown', why: 'an address built at run time' };
  }
  // A whole literal is what the browser's URL parser is given: it trims leading and trailing spaces and control
  // characters, drops a tab or newline anywhere, reads a backslash as a slash in a special scheme, and accepts a missing
  // or extra slash or an upper-case scheme. So it is parsed as supplied, and the hostname and port are its own (no port
  // for the scheme's default). Only text the parser refuses, or that is not whole, goes to the authority reader below.
  if (!prefixOnly) {
    let u: URL | null;
    try { u = new URL(text); } catch { u = null; }
    if (u !== null && /^(?:https?|wss?|ftp):$/.test(u.protocol) && u.hostname.length > 0 && u.hostname.length <= 253 && !u.hostname.startsWith('.') && !u.hostname.startsWith('-')) {
      return { t: 'host', host: u.port !== '' ? `${u.hostname}:${u.port}` : u.hostname, canonical: canonicalFetchHost(u.hostname) !== null };
    }
  }
  const special = /^(https?|wss?|ftp):/.exec(lower);
  if (special) {
    // `https:evil.com`, `https:/evil.com` and `https:///evil.com` all name evil.com when the base is another scheme.
    let j = special[0].length;
    while (t[j] === '/') j += 1;
    const r = readHostAt(t, j, special[1]);
    if (!r) return { t: 'unknown', why: 'host not readable' };
    if (prefixOnly && !r.complete) return { t: 'unknown', why: 'host built at run time' };
    return { t: 'host', host: r.host, canonical: r.canonical };
  }
  if (lower.startsWith('//')) {
    let j = 0;
    while (t[j] === '/') j += 1;
    const r = readHostAt(t, j);
    if (!r) return { t: 'unknown', why: 'host not readable' };
    if (prefixOnly && !r.complete) return { t: 'unknown', why: 'host built at run time' };
    return { t: 'host', host: r.host, canonical: r.canonical };
  }
  const colon = lower.indexOf(':');
  if (colon > 0 && colon < 12 && /^[a-z][a-z0-9+.-]*$/.test(lower.slice(0, colon))) {
    return { t: 'special', scheme: lower.slice(0, colon) };
  }
  if (prefixOnly && t.length === 0) return { t: 'unknown', why: 'built at run time' };
  return { t: 'relative' };
}

// `fetch:<host>` declarations are read by core's enforced grammar and matching rule (`fetch-declaration`), the same
// the broker applies, so the review's "declared" means exactly what the product means. These three stay as thin
// wrappers so the review's own callers read one vocabulary.
export interface FetchDeclaration { pattern: string }
export function parseFetchPermission(permission: unknown): FetchDeclaration | null {
  if (typeof permission !== 'string' || !isFetchPermission(permission) || fetchPermissionProblem(permission) !== null) return null;
  return { pattern: fetchPatternOf(permission) };
}

export function declaredFetchPatterns(permissions: unknown): string[] {
  return declaredFetchHosts(permissions).sort();
}

// A host is declared exactly when core says a declared pattern covers its canonical spelling. A host that isn't in
// the canonical spelling (a trailing dot, an upper-case letter, a Unicode name) is refused by the broker outright and
// is covered by nothing.
export function fetchDeclarationCovers(patterns: string[], host: string): boolean {
  const canonical = canonicalFetchHost(bareHost(host));
  return canonical !== null && fetchPatternsCovering(patterns, canonical).length > 0;
}

export { fetchPermissionProblem, isFetchPermission };

// Whether CSS selects on an attribute's value, one character or prefix at a
// time (`input[value^="a"]`), which is how a stylesheet alone can read a value
// out of the page. Selectors on class, id, style and similar are layout, not
// data, and don't count.
const LAYOUT_ATTRS = new Set(['class', 'id', 'style', 'type', 'role', 'lang', 'dir', 'rel', 'target', 'aria-label', 'aria-hidden']);
export function cssHasValueProbe(css: string): boolean {
  const text = css.length > 65536 ? css.slice(0, 65536) : css;
  const low = text.toLowerCase();
  let from = 0;
  let guard = 0;
  while (guard < 400) {
    guard += 1;
    const open = low.indexOf('[', from);
    if (open < 0) break;
    const close = low.indexOf(']', open + 1);
    const body = low.slice(open + 1, close < 0 ? Math.min(low.length, open + 201) : Math.min(close, open + 201));
    from = open + 1;
    let opAt = -1;
    let opLen = 1;
    for (let i = 0; i < body.length; i += 1) {
      const c = body[i];
      if (c === '=') { opAt = i; break; }
      if ((c === '^' || c === '$' || c === '*' || c === '|' || c === '~') && body[i + 1] === '=') { opAt = i; opLen = 2; break; }
    }
    if (opAt < 0) continue;
    const name = body.slice(0, opAt).trim();
    if (LAYOUT_ATTRS.has(name)) continue;
    if (opLen === 2 || name === 'value' || name.startsWith('data-') || name === 'href' || name === 'content') return true;
  }
  return false;
}

export interface HtmlFacts {
  // What makes the markup active (a script, a frame, an inline handler), or null.
  active: string | null;
  // Where its resource attributes (src, srcset, action, href, ...) point, when a host is named. Every occurrence of a
  // duplicated attribute is judged, not only the one the parser keeps.
  resources: Dest[];
  // A scan limit stopped it short, so it may have missed an attribute.
  truncated: boolean;
  // Regions the scan could not read (an unterminated comment, tag, script or style).
  unreadable: number;
  // Each `<meta http-equiv=refresh>`: an automatic navigation, with where it goes when that could be read. `read` is
  // 'none' (a bare delay: the same page), 'relative', 'host' (also listed in `resources`) or 'unreadable'.
  refreshes: { read: 'none' | 'relative' | 'host' | 'unreadable' }[];
  // Elements that repeat an attribute the review reads (`http-equiv`, `content`, `href`, `src`): the parser keeps the
  // first and drops the rest, so a repeat is suspicious on its own.
  duplicates: string[];
}

const isHtmlSpace = (ch: string | undefined): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\f' || ch === '\r';

const RESOURCE_ATTRS = new Set(['src', 'srcset', 'action', 'data', 'formaction', 'poster', 'href']);
const WATCHED_DUPLICATES = new Set(['http-equiv', 'content', 'href', 'src']);

// What handler-built markup would do once a sink parses it. The string is a handler's literal, not a shim field: shim
// fields go through the inject kinds' own policy. Everything here refuses and never approves: a text this can't read as
// plain is reported as active. Every fact comes from core's one markup scan (`scanMarkup`): attribute names are
// compared ASCII case-insensitively, values are decoded as an attribute's are, and nothing is read from raw text.
export function htmlFacts(html: string): HtmlFacts {
  const capped = html.length > 65536 ? html.slice(0, 65536) : html;
  const scan = scanMarkup(capped);
  const truncated = html.length > 65536 || scan.truncated;
  let script = false;
  let frame = false;
  let handler = false;
  const resources: Dest[] = [];
  const refreshes: { read: 'none' | 'relative' | 'host' | 'unreadable' }[] = [];
  const duplicates: string[] = [];
  // A reference the decoder doesn't know (`&foo;`) may spell anything: the value is unreadable, never trusted as is.
  let unreadable = scan.unreadable;
  const decode = (raw: string): string => {
    const text = decodeEntities(raw);
    if (/&[a-z][a-z0-9]*;/i.test(text)) unreadable += 1;
    return text;
  };
  const take = (value: string): void => { const dest = classifyUrlText(value, false); if (dest.t === 'host') resources.push(dest); };
  for (const el of scan.elements) {
    if (el.tag === 'script') script = true;
    if (el.tag === 'iframe' || el.tag === 'object' || el.tag === 'embed') frame = true;
    const byName = new Map<string, string[]>();
    for (const attr of el.attrs) {
      const name = attr.name.trim().toLowerCase();
      if (/^on[a-z]+$/.test(name)) handler = true;
      const list = byName.get(name);
      const decoded = decode(attr.value);
      if (list) list.push(decoded); else byName.set(name, [decoded]);
    }
    for (const [name, values] of byName) {
      if (el.duplicates.includes(name) && WATCHED_DUPLICATES.has(name)) duplicates.push(`${el.tag} ${name}`);
      if (!RESOURCE_ATTRS.has(name)) continue;
      for (const value of values) {
        if (name === 'srcset') { for (const candidate of value.split(',')) take(candidate.trim().split(/\s+/)[0] ?? ''); } else take(value.trim());
      }
    }
    if (el.tag === 'meta') {
      const kinds = byName.get('http-equiv');
      // An equivalent spelled with an entity this scan doesn't know can't be read as the word: it counts as a refresh.
      if (kinds !== undefined && kinds.some((k) => k.includes('&') || trimHtmlSpace(k).toLowerCase() === 'refresh')) {
        const contents = byName.get('content') ?? [];
        if (contents.length === 0) refreshes.push({ read: 'unreadable' });
        for (const content of contents) {
          const target = content.includes('&') ? null : refreshTarget(content.toLowerCase());
          if (target !== null && typeof target !== 'string') { resources.push(target); refreshes.push({ read: 'host' }); } else refreshes.push({ read: target ?? 'unreadable' });
        }
      }
    }
  }
  let active: string | null = null;
  if (script) active = 'a script element';
  else if (frame) active = 'an embedded frame or object';
  else if (handler) active = 'an inline event handler';
  else if (truncated) active = 'markup too large to read in full';
  else if (unreadable > 0) active = 'markup the scan could not read in full';
  return { active, resources, truncated, unreadable, refreshes, duplicates };
}

function trimHtmlSpace(text: string): string {
  let a = 0;
  let b = text.length;
  while (a < b && isHtmlSpace(text[a] ?? '')) a += 1;
  while (b > a && isHtmlSpace(text[b - 1] ?? '')) b -= 1;
  return text.slice(a, b);
}

// The steps the HTML spec takes on a refresh's `content`: a delay (digits and dots), optional `;` or `,`, optional
// `url` `=`, an optional quote, and the rest is the address. 'none' for a bare delay, a host's Dest when the rest is a
// whole address naming one, 'relative' when it is on the same site, null when it could not be read.
function refreshTarget(content: string): 'none' | 'relative' | Dest | null {
  let i = 0;
  const n = content.length;
  const skip = (): void => { while (i < n && isHtmlSpace(content[i] ?? '')) i += 1; };
  skip();
  while (i < n && /[0-9.]/.test(content[i] ?? '')) i += 1;
  skip();
  if (i >= n) return 'none';
  if (content[i] === ';' || content[i] === ',') i += 1;
  skip();
  if (content.startsWith('url', i)) {
    let k = i + 3;
    while (k < n && isHtmlSpace(content[k] ?? '')) k += 1;
    if (content[k] === '=') { i = k + 1; skip(); }
  }
  let rest = content.slice(i);
  const q = rest[0];
  if (q === '"' || q === "'") {
    const end = rest.indexOf(q, 1);
    rest = rest.slice(1, end < 0 ? rest.length : end);
  }
  rest = trimHtmlSpace(rest);
  if (rest === '') return 'none';
  const dest = classifyUrlText(rest, false);
  if (dest.t === 'host') return dest;
  if (dest.t === 'relative') return 'relative';
  return null;
}


// Where the resource references in a stretch of CSS point, for REPORTING only (the summary's host lists and an
// update's comparison). It never feeds the allow/refuse decision: whether CSS may name a resource at all is the
// shared reach policy's, made elsewhere and deliberately more conservative than this. A small CSS token pass
// (comments, strings, functions) so that an example in a comment or in an ordinary string (`content: "url(x)"`) is
// not reported as a destination, while a quoted argument inside a resource function is read. Where it can't
// classify a region (an unterminated comment or string, an escape, a character reference whose readings
// disagree about the host) it counts "a resource reference with an unreadable address", never nothing. Bounded: 64 KB
// of text and 200 references; `truncated` says when either stopped it.
export interface CssDestinations { hosts: string[]; unreadable: number; truncated: boolean }

const RESOURCE_FUNCTIONS = new Set(['url', 'image-set', '-webkit-image-set', 'src', 'image', 'cross-fade', '-webkit-cross-fade']);
const URL_LIST_FUNCTIONS = new Set(['image-set', '-webkit-image-set', 'src', 'image', 'cross-fade', '-webkit-cross-fade']);

export function cssResourceDestinations(css: string): CssDestinations {
  const text = css.length > 65536 ? css.slice(0, 65536) : css;
  const hosts = new Set<string>();
  let unreadable = 0;
  let refs = 0;
  let truncated = css.length > 65536;

  const target = (value: string): void => {
    refs += 1;
    // An escape or a comment inside an address is read by the browser differently from here: not guessed at.
    if (value.includes('\\') || value.includes('/*')) { unreadable += 1; return; }
    const literal = classifyUrlText(value, false);
    if (literal.t === 'host') hosts.add(literal.host);
    else if (literal.t === 'unknown') unreadable += 1;
  };

  // The end of a quoted string starting at `i` (the quote), honouring backslash escapes; -1 when unterminated.
  const stringEnd = (src: string, i: number): number => {
    const q = src[i];
    let j = i + 1;
    while (j < src.length) {
      const c = src[j];
      if (c === '\\') { j += 2; continue; }
      if (c === q) return j;
      if (c === '\n') return -1;
      j += 1;
    }
    return -1;
  };

  const isIdent = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_-]/.test(c);

  // One pass over a piece of CSS. `urlStrings` is set inside image-set() and the other lists of addresses, where a
  // bare string is an address.
  const scan = (src: string, urlStrings: boolean, depth: number): void => {
    let i = 0;
    while (i < src.length && refs < 200) {
      const c = src[i];
      if (c === '/' && src[i + 1] === '*') {
        const end = src.indexOf('*/', i + 2);
        if (end < 0) { unreadable += 1; return; }
        i = end + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        const end = stringEnd(src, i);
        if (end < 0) { unreadable += 1; return; }
        if (urlStrings) target(src.slice(i + 1, end));
        i = end + 1;
        continue;
      }
      if (c === '@') {
        let j = i + 1;
        while (j < src.length && isIdent(src[j])) j += 1;
        const name = src.slice(i + 1, j).toLowerCase();
        i = j;
        if (name === 'import') {
          while (i < src.length && isHtmlSpace(src[i])) i += 1;
          const q = src[i];
          if (q === '"' || q === "'") {
            const end = stringEnd(src, i);
            if (end < 0) { unreadable += 1; return; }
            target(src.slice(i + 1, end));
            i = end + 1;
          } else if (!src.slice(i, i + 4).toLowerCase().startsWith('url(')) unreadable += 1;
        }
        continue;
      }
      if (isIdent(c) && c !== undefined) {
        let j = i;
        while (j < src.length && isIdent(src[j])) j += 1;
        if (src[j] === '(') {
          const name = src.slice(i, j).toLowerCase();
          const open = j + 1;
          if (RESOURCE_FUNCTIONS.has(name) && depth < 4) {
            // the arguments, up to the matching close paren, quote-aware
            let k = open;
            let nest = 1;
            while (k < src.length && k < open + 2048) {
              const ch = src[k];
              if (ch === '"' || ch === "'") { const end = stringEnd(src, k); if (end < 0) { unreadable += 1; return; } k = end + 1; continue; }
              if (ch === '(') nest += 1;
              else if (ch === ')') { nest -= 1; if (nest === 0) break; }
              k += 1;
            }
            const inner = src.slice(open, k);
            if (name === 'url') {
              const t = inner.trim();
              const q = t[0];
              if (q === '"' || q === "'") {
                const end = stringEnd(t, 0);
                if (end < 0) unreadable += 1; else target(t.slice(1, end));
              } else target(t);
            } else if (URL_LIST_FUNCTIONS.has(name)) {
              if (inner.trim().length > 0 && !/["']|url\(/i.test(inner)) unreadable += 1;
              scan(inner, true, depth + 1);
            }
            i = k + 1;
            continue;
          }
          i = open;
          continue;
        }
        i = j;
        continue;
      }
      i += 1;
    }
    if (refs >= 200) truncated = true;
  };
  scan(text, false, 0);
  return { hosts: [...hosts].sort(), unreadable, truncated };
}

// The CSS inside markup, read through core's one markup scan (`markupCssSources`): exact `style` attributes decoded as an
// attribute is, and `<style>` bodies as raw text; each then goes through the stylesheet token pass above.
export function markupCssDestinations(html: string): CssDestinations {
  const sources = markupCssSources(html);
  const hosts = new Set<string>();
  let unreadable = sources.unreadable;
  let truncated = sources.truncated;
  for (const css of sources.styles) {
    const found = cssResourceDestinations(css);
    found.hosts.forEach((h) => hosts.add(h));
    unreadable += found.unreadable;
    truncated = truncated || found.truncated;
  }
  return { hosts: [...hosts].sort(), unreadable, truncated };
}
