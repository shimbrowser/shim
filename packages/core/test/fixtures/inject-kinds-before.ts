// A frozen copy of the markup policy as it was before its element scan became a tokenizer, kept so a harness can hold
// the new scan to refuse everything this one refused. Not imported by anything else.
// Pure logic for the Tier-2 declarative injection kinds — `inject-element`
// and `inject-html`. Static-only by contract: nothing that executes, embeds
// another document, or changes where the page navigates or submits —
// behavior belongs in `script` handlers where api.cleanup + self-healing
// apply. One policy (blockedTagReason + activeAttrReason) backs the lint
// validation, the html scan, the builder and the strip, so they can't
// disagree. Validation/scan run in main (spec-lint) with no DOM;
// builder/strip/placement run in the page's isolated world.
// The same file holds the one CSS-reach policy (`cssReachReason`): whether a
// stylesheet, a declaration value or a markup string can make the page request
// another address. A host that withholds a shim's code applies it to every
// piece of that shim's CSS, so a selector-driven beacon (an attribute selector
// beside a remote `url()`) has no way out through styling.
// Everything is bare-node testable (packages/core/test/inject-kinds-harness.ts).
import type { InjectNode } from '../../src/types';
import { isRecord } from '../../src/is-record';

const INJECT_PLACEMENTS = new Set(['before', 'after', 'prepend', 'append']);
const INJECT_MAX_DEPTH = 8;
const INJECT_MAX_NODES = 50;
const INJECT_HTML_MAX_CHARS = 32768;

const NODE_KEYS = new Set(['tag', 'text', 'attrs', 'style', 'children']);

// Elements that run script or load another document, or that change how the
// surrounding page resolves, refreshes or fetches. A <style> element stays:
// CSS is a shim's own capability (restyle reaches the same page).
const BLOCKED_TAGS = new Set([
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'portal', 'fencedframe', 'base', 'meta', 'link',
]);
const FORM_TARGET_ATTRS = new Set(['action', 'formaction']);
const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'data', 'poster', 'background', 'cite', 'srcset']);
// SMIL can write an attribute after every static check has run, so an
// animation may not target a URL attribute or an event handler.
const ANIMATION_TAGS = new Set(['animate', 'set', 'animatemotion', 'animatetransform']);
const ANIMATED_ACTIVE_ATTR = /^(?:href|xlink:href|src|on.*)$/i;
// data: stays only where it's plain media: an inline image on an <img>.
const DATA_URL_TAGS = new Set(['img', 'image', 'source', 'video', 'audio', 'input']);
const DATA_URL_ATTRS = new Set(['src', 'href', 'xlink:href', 'poster', 'srcset']);
const DATA_MEDIA_URL = /^data:(?:image|audio|video)\//i;

// Browsers strip ASCII whitespace and control chars from a URL's scheme before
// matching, so "  JavaScript\t:" executes — normalize the same way before
// comparing (the classic bypass). A char-code filter (not a regex control-char
// range) sidesteps ESLint's no-control-regex rule while doing the identical strip.
function normalizeUrl(value: string): string {
  let stripped = '';
  for (const ch of value) {
    if (ch.charCodeAt(0) > 0x20) stripped += ch;
  }
  return stripped.toLowerCase();
}

function isEventAttr(name: string): boolean {
  return /^on/i.test(name);
}

function normalizeTag(tag: unknown): string {
  return typeof tag === 'string' ? tag.trim().toLowerCase() : '';
}

function isBlockedTag(tag: unknown): boolean {
  return BLOCKED_TAGS.has(normalizeTag(tag));
}

// Why an attribute can't appear on `tag`, or null when it's static.
function activeAttrReason(tag: string, name: string, value: string): string | null {
  const attr = name.toLowerCase();
  if (isEventAttr(attr)) return 'an event handler';
  if (attr === 'srcdoc') return 'inline frame content';
  if (FORM_TARGET_ATTRS.has(attr)) return 'a form submission target';
  if (attr === 'ping') return 'a click beacon';
  if (ANIMATION_TAGS.has(tag) && attr === 'attributename' && ANIMATED_ACTIVE_ATTR.test(value.trim())) {
    return 'an animation of a URL or event attribute';
  }
  if (!URL_ATTRS.has(attr)) return null;
  const url = normalizeUrl(value);
  if (url.startsWith('javascript:')) return 'a javascript: URL';
  if (url.startsWith('vbscript:')) return 'a vbscript: URL';
  if (url.startsWith('data:')
    && !(DATA_URL_TAGS.has(tag) && DATA_URL_ATTRS.has(attr) && literalStartsWith(value, DATA_MEDIA_URL))) {
    return 'a data: URL outside an inline image, audio or video';
  }
  if (tag === 'use' && (attr === 'href' || attr === 'xlink:href') && !url.startsWith('#')) {
    return 'an external <use> reference';
  }
  return null;
}

// Validate an inject-element node tree. Returns human-readable problems
// (empty = valid). Pure JSON walk — no DOM, callable from main (spec-lint).
function validateInjectTree(root: unknown): string[] {
  const problems: string[] = [];
  let count = 0;
  const walk = (node: unknown, depth: number, isRoot: boolean): void => {
    if (!isRecord(node)) { problems.push('element node must be an object'); return; }
    count += 1;
    if (count > INJECT_MAX_NODES) return; // reported once below
    if (depth > INJECT_MAX_DEPTH) return;
    for (const k of Object.keys(node)) {
      if (!NODE_KEYS.has(k)) problems.push(`unknown element-node field "${k}" (allowed: tag, text, attrs, style, children)`);
    }
    const tag = node.tag;
    if (isRoot && (typeof tag !== 'string' || !tag.trim())) {
      problems.push('the root element node must have a "tag"');
    }
    if (!isRoot && tag === undefined && node.text === undefined) {
      problems.push('a child node needs a "tag" or "text"');
    }
    if (tag !== undefined && (typeof tag !== 'string' || !tag.trim())) {
      problems.push('"tag" must be a non-empty string');
    }
    if (isBlockedTag(tag)) {
      problems.push(`tag "${normalizeTag(tag)}" is active content — inject kinds are static-only; use a script handler for behavior`);
    }
    if (node.text !== undefined && typeof node.text !== 'string') {
      problems.push('"text" must be a string');
    }
    if (node.attrs !== undefined) {
      if (!isRecord(node.attrs)) problems.push('"attrs" must be an object of string values');
      else {
        for (const [name, value] of Object.entries(node.attrs)) {
          if (typeof value !== 'string') { problems.push(`attr "${name}" must be a string`); continue; }
          const reason = activeAttrReason(normalizeTag(tag), name, value);
          if (reason) {
            problems.push(`attr "${name}" is ${reason} — inject kinds are static-only; use a script handler for behavior`);
          }
        }
      }
    }
    if (node.style !== undefined) {
      if (!isRecord(node.style)) problems.push('"style" must be an object of string values');
      else for (const [k, v] of Object.entries(node.style)) {
        if (typeof v !== 'string') problems.push(`style "${k}" must be a string`);
      }
    }
    if (node.children !== undefined) {
      if (!Array.isArray(node.children)) problems.push('"children" must be an array');
      else for (const child of node.children) walk(child, depth + 1, false);
    }
  };
  walk(root, 1, true);
  if (count > INJECT_MAX_NODES) problems.push(`element tree has ${count} nodes (max ${INJECT_MAX_NODES})`);
  const depthOf = (node: unknown): number => {
    if (!isRecord(node) || !Array.isArray(node.children) || !node.children.length) return 1;
    return 1 + Math.max(...node.children.map(depthOf));
  };
  if (depthOf(root) > INJECT_MAX_DEPTH) problems.push(`element tree is ${depthOf(root)} levels deep (max ${INJECT_MAX_DEPTH})`);
  return problems;
}

const NAMED_ENTITIES: Record<string, string> = {
  colon: ':', tab: '\t', newline: '\n', lpar: '(', rpar: ')', amp: '&', quot: '"', apos: "'",
};

// Enough entity decoding for the scan to read a value the way the parser will
// ("java&#115;cript&colon;x"). Numeric references don't need their semicolon.
function decodeEntities(value: string): string {
  return value.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/gi, (whole, hex, dec, named) => {
    if (named !== undefined) return NAMED_ENTITIES[String(named).toLowerCase()] ?? whole;
    const code = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

// Heuristic active-content scan for an inject-html string — spec-lint runs in
// main with no DOM, so this tokenizes tags by regex and is warning-grade only
// (the runtime strip pass is the authoritative belt). It reads only the prefix
// the runtime parses, and applies the same policy to what it finds.
function scanHtmlForActiveContent(html: string): string[] {
  const found = new Set<string>();
  const markup = html.slice(0, INJECT_HTML_MAX_CHARS).replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  for (const element of markup.matchAll(/<([a-zA-Z][^\t\n\f\r />]*)((?:[^>"']|"[^"]*"|'[^']*')*)/g)) {
    const tag = (element[1] ?? '').toLowerCase();
    if (isBlockedTag(tag)) found.add(`the html contains a <${tag}> element`);
    for (const attr of (element[2] ?? '').matchAll(/([^\t\n\f\r =/>"']+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+)))?/g)) {
      const name = (attr[1] ?? '').toLowerCase();
      const reason = activeAttrReason(tag, name, decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? ''));
      if (reason) found.add(`the html contains ${reason} (${name})`);
    }
  }
  return [...found];
}

// --- CSS reach -------------------------------------------------------------
// What a piece of CSS may not do: name a resource. The rule is flat: CSS text of an untrusted shim contains no
// `url(`, no `@import`, no `image-set()` (or its prefixed form), `src()`, `image()` or `cross-fade()` at all, inline
// data image or fragment included. A literal allowance would need this scan to read the URL token exactly as Chromium's
// tokenizer does (its whitespace, its escapes, its unquoted-URL rules), and every difference between the two readings is
// a way to make the page request an address; refusing the function removes the reading. (`element()` is local and
// stays.) The one place an inline data image is still allowed is an HTML resource ATTRIBUTE, where the value is the
// whole attribute and no tokenizer sits between it and the browser.
// The text is read the way the parser will first: character references the
// html parser resolves, CSS escapes (`\75 rl(` is `url(`), comments (which can't
// split a token) and case. A refusal is the whole piece, never a partial strip,
// so there is no half-cleaned stylesheet to second-guess.
const CSS_RESOURCE_FUNCTIONS = ['image-set(', '-webkit-image-set(', 'src(', 'image(', 'cross-fade(', '-webkit-cross-fade('];

// CSS Syntax 3, preprocessing the input stream: CRLF, CR and FF are one newline, and
// NUL is U+FFFD. Done first in every reading, so a CRLF after a hex escape is the one
// whitespace character it is to the browser, not two characters to this check.
function preprocessCss(css: string): string {
  return css.replace(/\r\n?|\f/g, '\n').replace(/\0/g, '\ufffd');
}

// Consume an escaped code point (CSS Syntax 3): up to six hex digits and then one
// optional whitespace; zero, a surrogate or anything past U+10FFFF is U+FFFD; the end
// of input is U+FFFD; any other character stands for itself. A backslash before a
// newline is no escape here (a string continuation is the other reading, below).
function decodeCssEscapes(css: string): string {
  return css.replace(/\\(?:([0-9a-f]{1,6})[ \t\n]?|([^\n0-9a-f])|$)/gi, (_whole, hex, plain) => {
    if (hex !== undefined) {
      const code = parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
    }
    return plain === undefined ? '\ufffd' : String(plain);
  });
}

// The text is checked as it will be read AND as it might be, because a regex
// can't know where the browser's tokenizer puts a comment or a string: a variant
// with comments left in, one with them removed, one with them replaced by a space,
// each with CSS escapes decoded and not. Any variant that names a resource refuses
// the text. A comment delimiter that exists only after decoding is itself refused,
// since decoding is exactly how one gets built that the browser never sees.
function cssVariants(form: string): string[] {
  const entities = preprocessCss(form).toLowerCase();
  const out: string[] = [];
  // The raw text, the escapes decoded, and the escapes decoded with an escaped newline
  // dropped (inside a string it is a continuation, which can join `ur` and `l(`).
  for (const base of [entities, decodeCssEscapes(entities), decodeCssEscapes(entities.replace(/\\\n/g, ''))]) {
    out.push(base, base.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ''), base.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' '));
  }
  return out;
}

// How a string reaches the browser decides what the browser sees, so every caller says which:
//   css-text  text the engine writes as the text of a stylesheet or a style attribute (textContent,
//             setAttribute, the CSSOM): nothing decodes a character reference, so the literal IS what
//             the browser reads, and `&#100;ata:` is a relative address.
//   html      markup or an attribute inside markup that the HTML parser reads: character references
//             are decoded first. The literal AND the decoded form are both scanned and either reaching
//             out refuses (a false positive costs an untrusted shim one mutation).
export type ReachContext = 'css-text' | 'html';
// The forms a string may be read as in a context: what the browser will see, plus, for HTML, what it might.
function readings(value: string, context: ReachContext): string[] {
  if (context === 'css-text') return [value];
  const decoded = decodeEntities(value);
  return decoded === value ? [value] : [value, decoded];
}

function variantReason(css: string): string | null {
  if (css.includes('@import')) return 'an @import';
  for (const fn of CSS_RESOURCE_FUNCTIONS) {
    if (css.includes(fn)) return `${fn.replace(/\($/, '')}()`;
  }
  // Every url(), whatever it holds: nothing here reads a URL token.
  if (css.includes('url(')) return 'a url()';
  return null;
}

// Why this text can reach another address, or null when it can't, read as `context` says it reaches the browser.
function cssReachReason(text: string, context: ReachContext): string | null {
  const lower = preprocessCss(text).toLowerCase();
  for (const form of readings(text, context)) {
    const decoded = decodeCssEscapes(preprocessCss(form)).toLowerCase();
    if (decoded.includes('/*') && !lower.includes('/*')) return 'a comment that only exists once decoded';
    for (const variant of cssVariants(form)) {
      const reason = variantReason(variant);
      if (reason) return reason;
    }
  }
  return null;
}

// --- the stricter mode, for shims whose code is withheld ----------------------
// The same policy with nothing left to a later strip or a reader's good faith: any
// attribute that names a resource (a url, a source set, a poster, a background)
// must point at a fragment or an inline image, and any value of any attribute
// that carries CSS (`style`, SVG presentation attributes such as `fill` or
// `filter`) must pass cssReachReason. Names are read trimmed and case-folded, and
// every attribute is checked, so a duplicate or an odd spelling has no gap to use.
// Attributes that hold a LIST of urls (a source set, a ping list, an archive list).
// A prefix check on the first would pass the rest, and picking among candidates is
// the browser's job, so any non-empty value is refused rather than parsed.
const MULTI_URL_ATTRS = new Set(['srcset', 'imagesrcset', 'ping', 'archive']);
// Attributes the browser FETCHES from. Their value resolves against the document's
// <base>, so even a fragment or an empty value can name another origin: only an inline
// image is allowed. The exception is a link (`a`, `area`, svg `a`): it fetches nothing
// until followed, which is the person's own navigation, so a fragment stays there.
const FETCHING_ATTRS = new Set(['src', 'poster', 'background', 'data', 'href', 'xlink:href', 'manifest', 'codebase']);
const NAVIGATION_TAGS = new Set(['a', 'area']);
// Other attributes that hold a reference without fetching it: a fragment or an inline
// image, as before.
const REFERENCE_ATTRS = new Set(['action', 'formaction', 'longdesc', 'usemap', 'profile', 'cite']);
const RESOURCE_ATTRS = new Set([...MULTI_URL_ATTRS, ...FETCHING_ATTRS, ...REFERENCE_ATTRS]);

// INVARIANT: normalising is for REFUSING, never for APPROVING. Stripping and lowercasing aggressively before a refusal
// test (`javascript:`, `data:` outside media) can only over-refuse, which costs an untrusted shim one mutation. An
// ALLOWANCE judges the literal string, because the browser's own URL parser strips and trims in specific ways (tab and
// newline anywhere, only leading and trailing C0 and space) that this file does not model: `da ta:image/` or a scheme
// with an interior control is not a data URL to the browser, it resolves against the base and fetches. So an allowance
// is: after trimming only leading ASCII whitespace, the literal starts with exactly the allowed prefix (scheme and type
// case-insensitive, nothing between the letters), and holds no tab, newline or carriage return before the comma.
// Anything else is refused rather than modelled.
function literalStartsWith(form: string, prefix: RegExp): boolean {
  const trimmed = form.replace(/^[\t\n\f\r ]+/, '');
  if (!prefix.test(trimmed)) return false;
  const comma = trimmed.indexOf(',');
  return !/[\t\n\r]/.test(comma < 0 ? trimmed : trimmed.slice(0, comma));
}

// An address is judged on the exact string the browser will see in its context, and in HTML on every reading of it.
function inlineImage(value: string, context: ReachContext): boolean {
  return readings(value, context).every((form) => literalStartsWith(form, /^data:image\//i));
}

function localResource(value: string, context: ReachContext): boolean {
  return readings(value, context).every((form) => (
    form === '' || form.replace(/^[\t\n\f\r ]+/, '').startsWith('#') || literalStartsWith(form, /^data:image\//i)
  ));
}

// `context`: 'css-text' for an attribute set through the DOM (inject-element), 'html' for one read out of markup.
function untrustedAttrReason(tag: string, name: string, value: string, context: ReachContext): string | null {
  const attr = name.trim().toLowerCase();
  if (MULTI_URL_ATTRS.has(attr)) {
    // Exactly the empty string: Chromium's source-set parser splits on ASCII whitespace only, so any other spacing (an em
    // space, a no-break space) is a candidate URL, and JavaScript's idea of whitespace is not the browser's.
    if (value !== '') return `a ${attr}, which is a list of addresses`;
  } else if (FETCHING_ATTRS.has(attr)) {
    const navigates = NAVIGATION_TAGS.has(normalizeTag(tag)) && (attr === 'href' || attr === 'xlink:href');
    if (navigates ? !localResource(value, context) : !inlineImage(value, context)) return `a ${attr} that isn't an inline image (a fragment resolves against the page's base)`;
  } else if (REFERENCE_ATTRS.has(attr) && !localResource(value, context)) {
    return `a ${attr} that names another address`;
  }
  const css = cssReachReason(value, context);
  return css ? `${css} in "${attr}"` : null;
}

function nodeText(node: InjectNode): string {
  return (node.text ?? '') + (node.children ?? []).map(nodeText).join('');
}

// Why an inject-element tree can reach another address, or null.
function untrustedNodeReason(node: unknown): string | null {
  if (!isRecord(node)) return null;
  const n = node as InjectNode;
  // The exact string the builder emits (injectStyleText); a declaration it could not emit refuses the node here.
  const styleText = injectStyleText(n.style, true);
  if (styleText === null) return 'a style with a key or value the engine cannot emit';
  const styleReason = cssReachReason(styleText, 'css-text');
  if (styleReason) return styleReason;
  for (const [name, value] of Object.entries(n.attrs ?? {})) {
    const reason = typeof value === 'string' ? untrustedAttrReason(normalizeTag(n.tag), name, value, 'css-text') : null;
    if (reason) return reason;
  }
  if (normalizeTag(n.tag) === 'style') {
    const reason = cssReachReason(nodeText(n), 'css-text');
    if (reason) return reason;
  }
  for (const child of Array.isArray(n.children) ? n.children : []) {
    const reason = untrustedNodeReason(child);
    if (reason) return reason;
  }
  return null;
}

// Why an inject-html string can reach another address, or null. Markup can't be
// tokenized without a parser, so this is deliberately wider than the parse: the
// whole string must pass the CSS check, and any `name=` for a resource attribute
// anywhere in it (attribute or not) must be followed by a local value.
function untrustedHtmlReason(html: string): string | null {
  const css = cssReachReason(html, 'html');
  if (css) return css;
  // Nothing here out-parses the HTML tokenizer: where this scan's idea of "inert text" could
  // differ from the parser's, the text is scanned as live or refused. Comments, doctypes,
  // CDATA and processing instructions are refused (each ends differently than a regex
  // thinks: `<!-->`, `<!--->`, `--!>`), and so is a NUL. Everything else (raw-text and foreign
  // content such as textarea, title, style, xmp, noscript, template, svg) is read with its
  // tags and attributes taken at face value.
  if (html.includes('\0')) return 'a NUL character';
  if (/<[!?]/.test(html)) return 'a comment, doctype, CDATA section or processing instruction';
  const markup = html.slice(0, INJECT_HTML_MAX_CHARS);
  for (const element of markup.matchAll(/<([a-zA-Z][^\t\n\f\r />]*)((?:[^>"']|"[^"]*"|'[^']*')*)/g)) {
    const tag = (element[1] ?? '').toLowerCase();
    for (const attr of (element[2] ?? '').matchAll(/([^\t\n\f\r =/>"']+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+)))?/g)) {
      const reason = untrustedAttrReason(tag, attr[1] ?? '', attr[2] ?? attr[3] ?? attr[4] ?? '', 'html');
      if (reason) return reason;
    }
  }
  // The same names anywhere in the text, whatever the tag (a quote that is text to the parser
  // can swallow a tag here): links alone keep a fragment, and only while nothing in the text
  // is a tag that fetches through href. Both the literal and the decoded reading are scanned.
  for (const text of readings(markup, 'html')) {
    const fetchesByHref = /<\s*(?:use|image|feimage|link|script|style|base|a?nimate|set|mpath|textpath)\b/i.test(text);
    const strict = [...RESOURCE_ATTRS].filter((n) => !REFERENCE_ATTRS.has(n) && (fetchesByHref || (n !== 'href' && n !== 'xlink:href'))).map((n) => n.replace(/[-:]/g, '[-:]')).join('|');
    for (const m of text.matchAll(new RegExp(`(?:^|[^a-z0-9_-])(${strict})[\\t\\n\\f\\r ]*=[\\t\\n\\f\\r ]*(?:"([^"]*)"|'([^']*)'|([^\\t\\n\\f\\r >]*))`, 'gi'))) {
      const name = (m[1] ?? '').toLowerCase();
      const value = m[2] ?? m[3] ?? m[4] ?? '';
      if (MULTI_URL_ATTRS.has(name) ? value !== '' : !inlineImage(value, 'html')) return `a ${name} that isn't an inline image`;
    }
  }
  return null;
}

// The one serialisation of a restyle's properties and of an inject-element's inline style: what the engine
// writes into the page and what the reach policy scans are the same string. A property name is an
// identifier (an optional single leading hyphen covers vendor prefixes: `-webkit-line-clamp`) or a custom
// property (`--x`), nothing else: a key with `;`, `:`, `{`, whitespace or `(` is never legitimate, so it is
// never written into a declaration list. A value is a string, or for restyle a finite number; anything else
// (an array, an object with its own toString) has no serialisation.
// What one bad declaration does is decided by the caller: the engine (lenient) drops that declaration and
// emits the rest, as an authored shim's page would have shown it; the declarative tier's policy (strict)
// refuses the whole mutation, because it scans the string and must not accept what it could not account for.
// CSS ident code points: letters, digits, `_`, `-`, and every non-ASCII code point. Of those, controls (C0 and C1),
// separators (every space and line or paragraph separator) and lone surrogates are refused, and an escape is never
// accepted: a name that needs a backslash is refused. A delimiter, a quote, a paren or any ASCII control is not an ident code point.
const NON_ASCII_IDENT = '[^\\u0000-\\u007F\\p{Cc}\\p{Z}\\p{Cs}]';
const CSS_PROPERTY_NAME = new RegExp(`^(?:--(?:[A-Za-z0-9_-]|${NON_ASCII_IDENT})+|-?(?:[A-Za-z_]|${NON_ASCII_IDENT})(?:[A-Za-z0-9_-]|${NON_ASCII_IDENT})*)$`, 'u');
const isPropertyName = (key: string): boolean => CSS_PROPERTY_NAME.test(key);

// The keys of a style or property map that are not property names (for lint and diagnostics).
function invalidPropertyNames(map: unknown): string[] {
  return isRecord(map) ? Object.keys(map).filter((key) => !isPropertyName(key)) : [];
}

function declarationList(map: Record<string, unknown> | undefined, strict: boolean, numbers: boolean): string[] | null {
  const decls: string[] = [];
  for (const [key, value] of Object.entries(map || {})) {
    const valueOk = typeof value === 'string' || (numbers && typeof value === 'number' && Number.isFinite(value));
    if (!isPropertyName(key) || !valueOk) {
      if (strict) return null;
      continue;
    }
    decls.push(`${toKebab(key)}: ${String(value)}`);
  }
  return decls;
}

// The inline style an inject-element node is built with, and the string the reach policy scans: one function.
function injectStyleText(style?: Record<string, unknown>, strict = false): string | null {
  const decls = declarationList(style, strict, false);
  return decls === null ? null : decls.join('; ');
}

function restyleCssBody(props?: Record<string, unknown>, strict = false): string | null {
  const decls = declarationList(props, strict, true);
  return decls === null ? null : decls.map((d) => `${d} !important;`).join(' ');
}

const toKebab = (s: string): string => s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());

// Build a validated InjectNode tree into real DOM. createElement/textContent
// only — never innerHTML. Defensively skips active tags and attrs even though
// validation already rejected them (belt for hand-edited specs): a blocked
// root builds an empty span, a blocked child builds nothing.
function buildElement(node: InjectNode, doc: Document): HTMLElement {
  if (isBlockedTag(node.tag)) return doc.createElement('span');
  const el = doc.createElement(typeof node.tag === 'string' && node.tag.trim() ? node.tag : 'span');
  const tag = normalizeTag(el.tagName);
  for (const [name, value] of Object.entries(node.attrs || {})) {
    if (typeof value !== 'string') continue;
    if (activeAttrReason(tag, name, value)) continue;
    el.setAttribute(name, value);
  }
  const styleText = injectStyleText(node.style);
  if (styleText) el.setAttribute('style', styleText);
  if (typeof node.text === 'string' && node.text) el.appendChild(doc.createTextNode(node.text));
  for (const child of node.children || []) {
    if (child && typeof child.tag === 'string') {
      if (!isBlockedTag(child.tag)) el.appendChild(buildElement(child, doc));
    }
    else if (child && typeof child.text === 'string') el.appendChild(doc.createTextNode(child.text));
  }
  return el;
}

// Remove active content from a parsed tree in place; returns how many things
// were stripped (elements + attributes). Recurses into <template> content.
function stripActiveContent(root: Element): number {
  let stripped = 0;
  const visit = (el: Element): void => {
    const tag = (el.tagName || '').toLowerCase();
    if (BLOCKED_TAGS.has(tag)) { el.remove(); stripped += 1; return; }
    if (typeof (el as { getAttributeNames?: unknown }).getAttributeNames === 'function') {
      for (const name of [...el.getAttributeNames()]) {
        if (activeAttrReason(tag, name, el.getAttribute(name) ?? '')) {
          el.removeAttribute(name);
          stripped += 1;
        }
      }
    }
    const kids = [...(el.childNodes as unknown as ArrayLike<Node> & Iterable<Node>)];
    for (const child of kids) {
      if ((child as { nodeType?: number }).nodeType === 1) visit(child as Element);
    }
    const content = (el as { content?: Element }).content;
    if (tag === 'template' && content) {
      const inner = [...(content.childNodes as unknown as Iterable<Node>)];
      for (const child of inner) {
        if ((child as { nodeType?: number }).nodeType === 1) visit(child as Element);
      }
    }
  };
  visit(root);
  return stripped;
}

// Parse an inject-html string in a detached (inert) template, strip active
// content, and return the top-level elements. Bare top-level text is wrapped
// in a span so every output is an Element (the mount-strategy path expects
// HTMLElements).
function parseInjectHtml(html: string, doc: Document): { nodes: HTMLElement[]; stripped: number } {
  const tpl = doc.createElement('template') as HTMLTemplateElement;
  tpl.innerHTML = html.slice(0, INJECT_HTML_MAX_CHARS);
  const stripped = stripActiveContent(tpl.content as unknown as Element);
  const nodes: HTMLElement[] = [];
  for (const child of [...tpl.content.childNodes]) {
    if (child.nodeType === 1) nodes.push(child as HTMLElement);
    else if (child.nodeType === 3 && (child.textContent || '').trim()) {
      const span = doc.createElement('span');
      span.textContent = child.textContent;
      nodes.push(span);
    }
  }
  return { nodes, stripped };
}

// Insertion coordinates for a placement relative to the anchor. Null when
// impossible (before/after on a parent-less anchor — realistically only the
// document root); callers treat null as a no-op, not a throw.
function resolvePlacement(
  anchor: Element,
  placement: string | undefined,
): { parent: Node; before: Node | null } | null {
  const p = placement && INJECT_PLACEMENTS.has(placement) ? placement : 'after';
  if (p === 'prepend') return { parent: anchor, before: anchor.firstChild };
  if (p === 'append') return { parent: anchor, before: null };
  const parent = anchor.parentNode;
  if (!parent) return null;
  if (p === 'before') return { parent, before: anchor };
  return { parent, before: anchor.nextSibling };
}

// Engine-injected nodes (and their subtrees) are never anchor candidates:
// without this, a rule whose injected output matches its own anchor selector
// re-matches on every rescan and grows the DOM unboundedly (multi-match
// rules have no witness veto to stop it), and two rules can ping-pong the
// same way. Manual parent walk (not Element.closest) so bare-node harness
// stubs can exercise it.
function isEngineInjected(el: Element): boolean {
  let node: Element | null = el;
  while (node) {
    if (typeof node.getAttribute === 'function' && node.getAttribute('data-shim-injected') !== null) return true;
    node = node.parentElement;
  }
  return false;
}

export {
  INJECT_PLACEMENTS, INJECT_MAX_DEPTH, INJECT_MAX_NODES, INJECT_HTML_MAX_CHARS,
  restyleCssBody, injectStyleText, invalidPropertyNames, cssReachReason, untrustedNodeReason, untrustedHtmlReason, validateInjectTree, scanHtmlForActiveContent, buildElement, stripActiveContent,
  parseInjectHtml, resolvePlacement, isEngineInjected,
};
