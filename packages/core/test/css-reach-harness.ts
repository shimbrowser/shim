// Bare-node harness for the CSS-reach policy in packages/core/src/inject-kinds.ts:
// what a piece of CSS or markup may not do (name an address the page would
// request), and the ways of writing it that must not get past the check.
import { lintSpec } from '../src/spec-lint';
import { restyleCssBody, cssReachReason, untrustedHtmlReason, untrustedNodeReason } from '../src/inject-kinds';

let failures = 0;
function assert(cond: boolean, label: string): void {
  if (cond) { console.log(`  ok  ${label}`); return; }
  failures += 1;
  console.error(`  FAIL ${label}`);
}
// The stricter reading (HTML: the literal and the decoded form) for the general cases; the contexts are told apart below.
const refused = (css: string, label: string): void => assert(cssReachReason(css, 'html') !== null, `refuses ${label}`);
const allowed = (css: string, label: string): void => assert(cssReachReason(css, 'html') === null && cssReachReason(css, 'css-text') === null, `allows ${label}`);

// What ordinary shims write.
allowed('color: red; display: none', 'plain declarations');
refused('background: #fff url(#paint)', 'a fragment url: it resolves against the page\'s <base>');
refused('filter: url(#blur)', 'an svg filter reference, for the same reason');
refused('fill: url(#grad)', 'an svg paint server');
// CSS text of an untrusted shim names no resource at all, inline data images included: reading a URL token the way the
// browser's tokenizer does is exactly where the two readings differ, so no url() is read.
refused('background: url("data:image/png;base64,AAAA")', 'an inline image: no url() at all');
refused("background-image: url('data:image/svg+xml;utf8,<svg/>')", 'an inline svg image');
for (const space of ['\u00a0', '\u2003', '\u3000', '\ufeff', '\u1680', '\u2028']) {
  refused(`background: url(${space}data:image/png;base64,AAAA)`, `an unquoted url with a leading ${JSON.stringify(space)} (the browser keeps it in the URL)`);
  assert(cssReachReason(`background: url(${space}data:image/png;base64,AAAA)`, 'css-text') !== null, `css-text: the same, ${JSON.stringify(space)}`);
}
allowed('font-family: "Helvetica Neue", sans-serif; src: local(Arial)', 'local fonts');
allowed('.a[href^="https://x.test"] { color: red }', 'an attribute selector with no resource');
allowed('', 'empty css');

// How a string reaches the browser decides what the browser sees (ReachContext). Stylesheet text and DOM attributes
// are never entity-decoded: `&#100;ata:` there is a relative address, and fetches. Markup is decoded by the parser, so
// both readings are scanned.
{
  const disguised = 'background: url(&#100;ata:image/png;base64,AAAA)';
  assert(cssReachReason(disguised, 'css-text') !== null, 'css-text: an entity-disguised data: is judged on the literal, a relative address, and refused');
  assert(cssReachReason(disguised, 'html') !== null, 'html: refused too (the literal reading reaches out)');
  assert(cssReachReason('background: url(data:image/png;base64,AAAA)', 'css-text') !== null && cssReachReason('background: url(data:image/png;base64,AAAA)', 'html') !== null, 'a plain inline image in CSS is refused in both contexts');
  const built = 'background: ur&#108;(https://evil.test/x)';
  assert(cssReachReason(built, 'css-text') === null, 'css-text: a url function that exists only after decoding is not one here (nothing decodes it)');
  assert(cssReachReason(built, 'html') !== null, 'html: the decoded reading reaches out, refused');
  assert(untrustedNodeReason({ tag: 'img', attrs: { src: '&#100;ata:image/png;base64,AAAA' } }) !== null, 'inject-element: an attribute set through the DOM is literal, so an entity-disguised data: is refused');
  assert(untrustedNodeReason({ tag: 'img', attrs: { src: 'data:image/png;base64,AAAA' } }) === null, '…and a real inline image is allowed');
  assert(untrustedHtmlReason('<img src="&#100;ata:image/png;base64,AAAA">') !== null, 'inject-html: refused on its literal reading');
  assert(untrustedHtmlReason('<img src="data:image/png;base64,AAAA">') === null, '…and a real inline image is allowed');
  assert(untrustedNodeReason({ tag: 'style', text: 'a { background: url(&#100;ata:image/png;base64,AAAA) }' }) !== null, 'a <style> element\'s text is css-text: refused');
  assert(untrustedNodeReason({ tag: 'style', text: 'a { background: url(data:image/png;base64,AAAA) }' }) !== null, '...and so is a plain inline image in it');
  assert(untrustedNodeReason({ tag: 'div', attrs: { style: 'background: url(data:image/png;base64,AAAA)' } }) !== null, '...and in a style attribute');
  assert(untrustedHtmlReason('<div style="background: url(data:image/png;base64,AAAA)"></div>') !== null, '...and in markup\'s style attribute');
}

// Approving never normalises: only the literal, trimmed of leading ASCII whitespace, with exactly `data:image/` and no
// tab, newline or carriage return before the comma. What the browser would not read as a data URL is not approved.
{
  const img = (src: string, context: 'css-text' | 'html' = 'css-text'): boolean => untrustedNodeReason({ tag: 'img', attrs: { src } }) === null || context === 'html' && untrustedHtmlReason(`<img src="${src}">`) === null;
  const accepted = (src: string): boolean => untrustedNodeReason({ tag: 'img', attrs: { src } }) === null && untrustedHtmlReason(`<img src="${src}">`) === null;
  assert(accepted('data:image/png;base64,AAAA') && accepted('  DATA:IMAGE/png;base64,AAAA'), 'a literal data:image/ prefix, any case, leading whitespace trimmed');
  for (const bad of ['da ta:image/png;base64,AAAA', 'data :image/png,AAAA', 'data:ima ge/png,AAAA', '\u0001data:image/png,AAAA', 'da\tta:image/png,AAAA', 'data:image/p\nng,AAAA', 'data:image/p\rng,AAAA', 'data: image/png,AAAA']) {
    assert(untrustedNodeReason({ tag: 'img', attrs: { src: bad } }) !== null, `inject-element refuses ${JSON.stringify(bad)}`);
    assert(untrustedHtmlReason(`<img src="${bad}">`) !== null, `inject-html refuses ${JSON.stringify(bad)}`);
  }
  assert(img('data:image/png;base64,AAAA'), 'control');
  assert(untrustedNodeReason({ tag: 'a', attrs: { href: '#top' } }) === null && untrustedNodeReason({ tag: 'a', attrs: { href: '  #top' } }) === null, 'a fragment link literal is allowed');
  assert(untrustedNodeReason({ tag: 'a', attrs: { href: '\u0001#top' } }) !== null, '…but not behind a control character');
}

// Property names follow CSS ident code points: non-ASCII is allowed, delimiters, quotes, parens, escapes and controls are not.
{
  const { invalidPropertyNames } = require('../src/inject-kinds') as typeof import('../src/inject-kinds');
  const ok = (name: string): boolean => invalidPropertyNames({ [name]: 'x' }).length === 0;
  for (const name of ['--café', '--\u{1F600}', '--\u65E5\u672C\u8A9E', 'color', '-webkit-line-clamp', '--x', '--a-b_c', 'caf\u00E9', '-\u00E9t\u00E9']) assert(ok(name), `allows ${JSON.stringify(name)}`);
  for (const name of ['a;b', 'a:b', 'a{b', 'a}b', 'a b', 'a\tb', 'a\nb', 'a"b', "a'b", 'a(b', 'a)b', 'a\\b', 'a\u0001b', 'a\u0085b', 'a\u00A0b', 'a\u2028b', 'a\uD800b', '--', '', '9a', '--a b', '--a;b', '--a\\41', '--\u0085']) assert(!ok(name), `refuses ${JSON.stringify(name)}`);
}

// The beacon the policy exists for.
refused('.a[value^="a"] { background: url(https://evil.test/a) }', 'a remote url');
refused('background: url("//evil.test/x")', 'a protocol-relative url');
refused("background: url('http://evil.test/x')", 'a single-quoted url');
refused('background: url( https://evil.test/x )', 'a url with inner spaces');
refused('background: url(data:text/html,x)', 'a data url that is not an image');
refused('background: url(/relative.png)', 'a same-origin url (the page still makes the request)');
refused('list-style-image: url(x)', 'a bare relative url');
refused('cursor: url(x), auto', 'a cursor url');
refused('background: url(#a), url(https://evil.test/x)', 'a remote url after an allowed one');
refused('content: url(https://evil.test/x)', 'a content url');

// The scan reads text, not tokens, so a string that only says url( is refused too.
refused('content: "url(not a function)"', 'a string that only says url(');

// Other ways a stylesheet names a resource.
refused('@import "https://evil.test/x.css"', 'an @import string');
refused("@import url('https://evil.test/x.css')", 'an @import url');
refused('@IMPORT "x"', 'an upper-case @import');
refused('background: image-set("https://evil.test/x" 1x)', 'image-set with a string');
refused('background: -webkit-image-set(url(x) 1x)', 'the prefixed image-set');
refused('background: src("x")', 'src()');
refused('background: image("x")', 'image()');
refused('background: cross-fade(url(x), url(y), 50%)', 'cross-fade');

// Ways of writing url( that the parser still reads as url(.
refused('background: URL(https://evil.test/x)', 'upper-case URL');
refused('background: u\\72l(https://evil.test/x)', 'an escaped letter');
refused('background: \\75 rl(https://evil.test/x)', 'an escaped letter with its terminator');
refused('background: \\000075rl(https://evil.test/x)', 'a long hex escape');
refused('background: ur\\6c(https://evil.test/x)', 'an escape at the end of the name');
refused('@\\69mport "x"', 'an escaped @import');
refused('background: ur/**/l(https://evil.test/x) url(https://evil.test/y)', 'a comment beside a real url');
refused('background: url(https://evil.test/x/*)', 'a comment opener inside an unquoted url body');
refused('background: url("https://evil.test/x)', 'an unterminated string');
refused('background: url(https://evil.test/x', 'an unterminated url');

// In markup: character references are resolved first, as the html parser does.
refused('<div style="background: u&#114;l(https://evil.test/x)">', 'a decimal reference inside style');
refused('<div style="background: u&#x72;l(https://evil.test/x)">', 'a hex reference inside style');
refused('<style>.a { background: url(https://evil.test/x) }</style>', 'a style element');
allowed('<div style="color: red">hi</div>', 'markup with a plain style');

// Parser differentials: a comment the regex sees and the browser doesn't, or the reverse.
refused('content: "/*"; background: url(https://evil.test/x); x: "*/"', 'a url between two strings that each hold a comment delimiter');
refused('a { b: \\2f\\2a } url(https://evil.test/x) \\2a\\2f', 'a comment that only exists once escapes are decoded');
refused('a { b: &#47;&#42; } url(https://evil.test/x) &#42;&#47;', 'a comment that only exists once references are decoded');
refused('background: /* x */ url(https://evil.test/x)', 'a url after a comment');
refused('background: u/**/rl(x) url(//evil.test/y)', 'a comment inside a name beside a real url');
allowed('background: red /* note */', 'a comment that names nothing');

// CSS input preprocessing and the escape grammar (CSS Syntax 3).
refused('background: \\75\r\nrl(https://evil.test/x)', 'a hex escape ended by CRLF: one whitespace to the browser');
refused('background: \\75\rrl(https://evil.test/x)', 'a hex escape ended by a lone CR');
refused('background: \\75\frl(https://evil.test/x)', 'a hex escape ended by a form feed');
refused('background: \\75\nrl(https://evil.test/x)', 'a hex escape ended by LF');
allowed('background: \\75 \nrl(https://evil.test/x)', 'a space ends the escape, so a newline after it is a gap in the name, not url( (the browser agrees)');
refused('background: \\000075rl(https://evil.test/x)', 'six hex digits');
allowed('background: \\0000075rl(https://evil.test/x)', 'six digits end at the sixth: the rest is `5rl(`, not url( (the browser agrees)');
refused('background: ur\\\nl(https://evil.test/x)', 'an escaped newline inside a name (a string continuation reading)');
refused('background: u\0rl(https://evil.test/x) url(//evil.test/y)', 'a NUL in the text, which the browser reads as U+FFFD');
refused('background: \\d800 url(https://evil.test/x)', 'a surrogate escape beside a real url');
refused('background: \\110000 url(https://evil.test/x)', 'an out-of-range escape beside a real url');
refused('background: url(https://evil.test/x) \\', 'a trailing backslash at the end of input');
allowed('background: \\63 olor', 'an escape that decodes to something harmless');

// The stricter mode, for an element tree.
const node = (n: object): string | null => untrustedNodeReason(n);
assert(node({ tag: 'b', text: 'hi', attrs: { class: 'x' } }) === null, 'a plain element passes');
assert(node({ tag: 'style', children: [{ text: '.a{background:url(' }, { text: 'https://evil.test/x)}' }] }) !== null, 'css split across child text nodes in a style element');
assert(node({ tag: 'style', text: '.a{}', children: [{ tag: 'b', children: [{ text: '@imp' }, { text: 'ort "x"' }] }] }) !== null, 'css split across nested descendants');
for (const name of ['STYLE', 'Style', ' style', 'style ', 'sTyLe\t']) {
  assert(node({ tag: 'div', attrs: { [name]: 'background:url(https://evil.test/x)' } }) !== null, `the style attribute spelled "${name.trim()}"`);
}
for (const name of ['src', 'SRC', 'href', 'poster', 'srcset', 'background', ' data', 'xlink:href', 'cite', 'ping', 'formaction']) {
  assert(node({ tag: 'img', attrs: { [name]: 'https://evil.test/x' } }) !== null, `${name.trim()} naming another address`);
  assert(node({ tag: 'img', attrs: { [name]: '/relative.png' } }) !== null, `${name.trim()} naming this site`);
}
assert(node({ tag: 'img', attrs: { src: 'data:image/png;base64,AAAA' } }) === null, 'an inline image src');
assert(node({ tag: 'use', attrs: { href: '#icon' } }) !== null, 'a fragment href on use: it fetches against the page\'s base');
assert(node({ tag: 'a', attrs: { href: '#top' } }) === null, 'a fragment href on a link, which fetches nothing until followed');
assert(node({ tag: 'a', attrs: { href: 'https://evil.test/' } }) !== null, 'a remote link');
assert(node({ tag: 'img', attrs: { src: '#x' } }) !== null, 'a fragment src');
assert(node({ tag: 'img', attrs: { src: '' } }) !== null, 'an empty src');
assert(node({ tag: 'video', attrs: { poster: '#p' } }) !== null, 'a fragment poster');
assert(node({ tag: 'image', attrs: { 'xlink:href': '#i' } }) !== null, 'svg image xlink:href');
assert(node({ tag: 'feImage', attrs: { href: '#i' } }) !== null, 'feImage href');
assert(node({ tag: 'td', attrs: { background: '#b' } }) !== null, 'a fragment background');
assert(node({ tag: 'img', attrs: { src: 'data:text/html,<b>' } }) !== null, 'a data url that is not an image');
assert(node({ tag: 'rect', attrs: { fill: 'url(https://evil.test/x)' } }) !== null, 'an svg presentation attribute with a remote url()');
assert(node({ tag: 'rect', attrs: { fill: 'red', stroke: 'blue' } }) === null, 'svg presentation attributes with plain values');
assert(node({ tag: 'rect', attrs: { filter: 'url(#blur)' } }) !== null, 'a filter reference resolves against the base');
assert(node({ tag: 'div', children: [{ tag: 'div', children: [{ tag: 'img', attrs: { SRC: '//evil.test/x' } }] }] }) !== null, 'a deep descendant');

// The stricter mode, for markup.
const html = (h: string): string | null => untrustedHtmlReason(h);
assert(html('<b>hi</b> <a href="#top">top</a>') === null, 'markup with a fragment link');
assert(html('<img src="#x">') !== null, 'a fragment img in markup');
assert(html('<svg><use href="#x"/></svg>') !== null, 'svg use with a fragment in markup');
assert(html('<svg><use xlink:href="#x"/></svg>') !== null, 'xlink:href on use');
assert(html('<a href="#x" src="#y">l</a>') !== null, 'a link carrying a src');
assert(html('<img src="data:image/gif;base64,AAAA" alt="x">') === null, 'an inline image still passes');
assert(html('<img src="https://evil.test/x">') !== null, 'a remote img');
assert(html("<img SRC='//evil.test/x'>") !== null, 'an upper-case single-quoted src');
assert(html('<img src=https://evil.test/x>') !== null, 'an unquoted src');
assert(html('<img src = "x.png">') !== null, 'a relative src with spaces around =');
assert(html('<img src="h&#116;tps://evil.test/x">') !== null, 'a src with a character reference');
assert(html('<img srcset="a.png 1x">') !== null, 'a srcset');
assert(html('<table background="x.png">') !== null, 'a background attribute');
assert(html('<video poster="x.png">') !== null, 'a poster');
assert(html('<svg><rect fill="url(https://evil.test/x)"/></svg>') !== null, 'an svg fill url');
assert(html('<img src="data:image/gif;base64,AAAA">') === null, 'an inline image');
assert(html('<a href=javascript:x>') !== null, 'a javascript url');
// Where the checker's "inert" and the parser's differ: scanned as live, or refused.
for (const evil of ['<!--><img src=https://evil.test/x>-->', '<!---><img src=https://evil.test/x>-->', '<!-- --!><img src=https://evil.test/x>', '<!-- a --><img src=https://evil.test/x>', '<![CDATA[<img src=https://evil.test/x>]]>', '<?x <img src=https://evil.test/x> ?>', '<!doctype html><img src=https://evil.test/x>']) {
  assert(html(evil) !== null, `markup that hides a url behind ${evil.slice(0, 18)}`);
}
for (const [name, doc] of Object.entries({
  textarea: '<textarea><img alt="></textarea><img src=https://evil.test/x>">',
  title: '<title><img src=https://evil.test/x></title>', style: '<style><img src=https://evil.test/x></style>', xmp: '<xmp><img src=https://evil.test/x></xmp>',
  noscript: '<noscript><img src=https://evil.test/x></noscript>', template: '<template><img src=https://evil.test/x></template>',
  svg: '<svg><desc><img src=https://evil.test/x></desc></svg>', math: '<math><annotation-xml><img src=https://evil.test/x></annotation-xml></math>',
  useHref: '<textarea><use alt="></textarea><use href=https://evil.test/x>">', nul: '<img src=https://evil.test/x\0>',
})) assert(html(doc) !== null, `a url inside ${name}`);
assert(html('<a href="#a">x</a><b>y</b>') === null, 'plain markup with a fragment link still passes');
const mixed = 'data:image/gif;base64,R0lGODlhAQABAAAAACw= 1x, https://evil.test/x 2x';
assert(html(`<img srcset="${mixed}">`) !== null, 'a source set whose first candidate is inline and second is remote');
assert(html(`<img srcset='data:image/gif;base64,AAAA'>`) !== null, 'even an all-inline source set: lists are refused, not parsed');
// A list is empty only as the exact empty string: the browser splits a source set on ASCII whitespace alone, so any other
// spacing is a candidate URL (and a JavaScript trim would have called it empty).
for (const space of ['\u00a0', '\u2003', '\u3000', '\ufeff', ' ', '\t']) {
  for (const attr of ['srcset', 'imagesrcset', 'ping', 'archive']) {
    assert(html(`<img ${attr}="${space}">`) !== null, `${attr}="${JSON.stringify(space)}" is refused in markup`);
    assert(node({ tag: 'img', attrs: { [attr]: space } }) !== null, `${attr}=${JSON.stringify(space)} is refused on a node`);
  }
}
assert(html('<img srcset="">') === null && node({ tag: 'img', attrs: { srcset: '' } }) === null, 'the exact empty string is still empty');
assert(html('<img srcset=\u00a0>') !== null, 'an unquoted value of non-ASCII spacing is a value, not the end of the attribute');
assert(html('<link imagesrcset="a.png 1x">') !== null, 'imagesrcset');
assert(html('<a ping="https://evil.test/x">x</a>') !== null, 'ping');
assert(html('<object archive="a.jar b.jar">') !== null, 'archive');
assert(html('<img srcset="">') === null, 'an empty source set');
assert(node({ tag: 'img', attrs: { srcset: mixed } }) !== null, 'the mixed source set on an element');
assert(node({ tag: 'img', attrs: { SrcSet: mixed } }) !== null, '…in any spelling');
assert(node({ tag: 'a', attrs: { ping: 'https://evil.test/x' } }) !== null, 'ping on an element');

// One serialisation for the policy and the engine: values with no serialisation are refused by the policy (strict)
// and dropped, declaration by declaration, by the engine.
assert(restyleCssBody({ color: 'red', 'z-index': 3 }) === 'color: red !important; z-index: 3 !important;', 'strings and finite numbers');
assert(restyleCssBody({ background: ['url(https://evil.test/x)'] as unknown as string }, true) === null, 'an array value has no serialisation');
assert(restyleCssBody({ background: { toString: () => 'url(https://evil.test/x)' } as unknown as string }, true) === null, 'an object with its own toString has none');
assert(restyleCssBody({ order: NaN as unknown as string }, true) === null && restyleCssBody({ order: Infinity as unknown as string }, true) === null, 'a non-finite number has none');
assert(restyleCssBody({ a: null as unknown as string }, true) === null && restyleCssBody({ a: true as unknown as string }, true) === null, 'null and booleans have none');

assert(restyleCssBody({ color: 'red', background: ['x'] as unknown as string }) === 'color: red !important;', 'the engine drops the declaration it cannot emit and keeps the rest');

{
  const spec = { id: 's', version: 1, match: { hosts: ['example.com'] }, rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: 'body' } }, mutations: [{ kind: 'restyle', properties: { 'a;b': 'x', '-webkit-line-clamp': '3' } }] }] };
  const out = lintSpec(spec);
  assert(out.warnings.some((w) => /style key "a;b" is not a CSS property name/.test(w)) && !out.warnings.some((w) => /style key "-webkit/.test(w)), 'lint warns on the one bad key, not on a vendor-prefixed one');
  assert(out.errors.length === 0, 'and does not reject the emit');
}

// A whole-patch stylesheet for an id with a supplementary character or a lone surrogate is installed once and found
// again to be removed: it is found by comparing the attribute, not by a selector that would have to spell the id.
{
  const sheets: Array<{ attrs: Map<string, string>; textContent: string; removed: boolean; isConnected: boolean; getAttribute(n: string): string | null; setAttribute(n: string, v: string): void; remove(): void }> = [];
  class FakeStyle {
    attrs = new Map<string, string>(); textContent = ''; removed = false; isConnected = true;
    getAttribute(n: string): string | null { return this.attrs.get(n) ?? null; }
    setAttribute(n: string, v: string): void { this.attrs.set(n, v); }
    remove(): void { this.removed = true; sheets.splice(sheets.indexOf(this as never), 1); }
  }
  const g = globalThis as unknown as Record<string, unknown>;
  g.HTMLStyleElement = FakeStyle;
  g.document = {
    createElement: () => new FakeStyle(),
    head: { appendChild: (el: never) => { sheets.push(el); } },
    querySelector: () => null,
    querySelectorAll: (sel: string) => (sel === 'style[data-shim]' ? sheets.filter((e) => e.attrs.has('data-shim')) : []),
  };
  const { injectStyle, findStyleById, cssAttrValue } = require('../src/css-sheets') as typeof import('../src/css-sheets');
  assert(cssAttrValue('\u{1F600}') === '\\1f600 ', 'a supplementary character is one escape, by code point');
  for (const id of ['patch-a\u{1F600}b', 'patch-\uD800lone', 'patch-x"] { color: red } [y="', 'patch-\u{1F468}\u200D\u{1F4BB}']) {
    injectStyle(id, 'a{}');
    injectStyle(id, 'a{}');
    assert(sheets.filter((e) => e.getAttribute('data-shim') === id).length === 1, `installed once, not twice: ${JSON.stringify(id)}`);
    const found = findStyleById(id);
    assert(found !== null, `found again for teardown: ${JSON.stringify(id)}`);
    found?.remove();
    assert(findStyleById(id) === null && !sheets.some((e) => e.getAttribute('data-shim') === id), `and removed: ${JSON.stringify(id)}`);
  }
  assert(/findStyleById\(patchSheetId\)/.test(require('node:fs').readFileSync('packages/core/src/engine.ts', 'utf8')), 'the engine\'s teardown finds its sheet the same way');
  delete g.document;
  delete g.HTMLStyleElement;
}

// Generated selectors never carry shim-supplied text as it came.
{
  const { safeToken, cssAttrValue } = require('../src/css-sheets') as typeof import('../src/css-sheets');
  assert(safeToken('shim-a-b-hide') === 'shim-a-b-hide', 'a plain token stands for itself');
  for (const evil of ['x"] { background: url(https://evil.test/x) } [y="', 'a b', 'a\\"b', 'a}b', 'a\nb', 'é', '']) {
    const t = safeToken(evil);
    assert(/^[A-Za-z0-9_-]+$/.test(t) && t !== evil, `an id with CSS syntax becomes an opaque token: ${JSON.stringify(evil).slice(0, 30)}`);
    assert(safeToken(evil) === t, 'and the same id is the same token every time');
  }
  assert(safeToken(`shim-ids-${undefined}-hide`) === 'shim-ids-undefined-hide' && safeToken('shim-ids--hide') === 'shim-ids--hide', 'a rule with no id, or an empty one, makes a plain token that insert and teardown agree on');
  assert(safeToken('a b') !== safeToken('a c'), 'different ids stay different');
  assert(safeToken(safeToken('x"] {')) === safeToken('x"] {'), 'a safe token is its own safe token');
  const { envKey } = require('../src/css-sheets') as typeof import('../src/css-sheets');
  for (const raw of ['shim-a-b-replace-root', 'shim-a b-"x"-replace-root']) {
    assert(envKey(raw) === `${safeToken(raw)}::env`, 'the route environment key is the safe token plus its suffix, and nothing sanitises that key again');
  }
  assert(!/["{}\]]/.test(cssAttrValue('x"] { } \\')), 'an attribute value is escaped');
}

console.log(failures === 0 ? 'css-reach-harness: OK' : `css-reach-harness: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
