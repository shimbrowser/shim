// Holds the markup tokenizer (the one scan behind the untrusted-markup policy and the review) to the scan it replaced:
// everything the old regex scan refused, the tokenizer refuses, and the stray-quote forms that hid an element from it
// are refused now. `fixtures/inject-kinds-before.ts` is the frozen old policy.
//
//   node out/packages/core/test/markup-tokenizer-harness.js

import { untrustedHtmlReason, scanHtmlForActiveContent, tokenizeMarkup } from '../src/inject-kinds';
import { extractHosts } from '../src/review-hosts';
import { untrustedHtmlReason as oldUntrusted, scanHtmlForActiveContent as oldScan } from './fixtures/inject-kinds-before';

let failures = 0;
function check(label: string, cond: boolean, detail?: unknown): void {
  if (cond) console.log(`  ok  ${label}`);
  else { failures += 1; console.error(`  FAIL ${label}${detail === undefined ? '' : ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`); }
}

// Refused by either check the markup goes through: the untrusted tier's policy, or the active-content scan.
const refusedNew = (m: string): boolean => untrustedHtmlReason(m) !== null || scanHtmlForActiveContent(m).length > 0;
const refusedOld = (m: string): boolean => oldUntrusted(m) !== null || oldScan(m).length > 0;

console.log('the stray-quote forms that hid an element from the old scan');
{
  const hidden: [string, string][] = [
    ['a hidden img', '<a title=x"><img src=https://evil.example/p.gif>">'],
    ['a hidden iframe', '<a title=x"><iframe src=https://evil.example/f></iframe>">'],
    ['a hidden style', '<a title=x"><style>a{background:url(https://evil.example/x)}</style>">'],
    ['a hidden event handler', '<a title=x"><img onerror=alert(1)>">'],
    ['a hidden handler on a div', `<a title=x'><div onmouseover=alert(1)>'>`],
    ['a quote in a tag name', '<a"b><img onerror=alert(1)>'],
    ['an equals sign before any name', '<img =src=x onerror=alert(1)>'],
    ['attributes separated by a slash', '<img/src=https://evil.example/p.gif/onerror=alert(1)>'],
    ['a NUL', '<img src=x\0 onerror=alert(1)>'],
    ['upper-case names', '<IMG SRC=https://evil.example/p.gif ONERROR=alert(1)>'],
    ['a nested < inside an unquoted value', '<a href=<img src=https://evil.example/p.gif>>'],
    ['an event handler after a stray quote in a value', '<p class=a"b onclick=alert(1)>x</p>'],
  ];
  for (const [label, markup] of hidden) {
    check(`${label} is refused now`, refusedNew(markup), markup);
  }
  const names = hidden.filter(([, m]) => !refusedOld(m)).map(([l]) => l);
  console.log(`  (the old scan accepted: ${names.join('; ') || 'none of these'})`);
  check('the old scan did accept a handler written after a stray quote in an unquoted value (a real bypass of its per-tag rules)', !refusedOld('<p class=a"b onclick=alert(1)>x</p>'));
}

console.log('never more permissive than the old scan');
{
  // A fixed corpus of adversarial strings plus a deterministic random walk over tag-shaped fragments.
  const fragments = ['<', '>', '/', '=', '"', "'", ' ', '\t', '\n', 'a', 'img', 'src', 'href', 'on', 'error', 'click', 'style', 'script', 'iframe', 'title', 'textarea', '<!--', '-->', '--!>', '<!', '<?', 'https://evil.example/', 'javascript:', 'url(', '&#34;', '&quot;', '&colon;', '\0', 'x', 'srcset', 'data:', 'svg', 'use', 'base', 'link', 'meta', 'http-equiv', 'refresh', 'content', '<img src=', '<a title=', '<p ', '</a>', '</p>'];
  let seed = 12345;
  const rand = (n: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  let looser = 0;
  let stricter = 0;
  let total = 0;
  const examples: string[] = [];
  for (let k = 0; k < 20000; k += 1) {
    let text = '';
    const len = 3 + rand(14);
    for (let i = 0; i < len; i += 1) text += fragments[rand(fragments.length)] ?? '';
    total += 1;
    const before = refusedOld(text);
    const after = refusedNew(text);
    if (before && !after) { looser += 1; if (examples.length < 5) examples.push(JSON.stringify(text)); }
    if (!before && after) stricter += 1;
  }
  console.log(`  (${total} strings: ${stricter} newly refused, ${looser} newly accepted)`);
  check('no generated string the old scan refused is accepted now', looser === 0, examples);
}

console.log('the tokenizer follows the HTML tokenizer');
{
  const t = (markup: string): ReturnType<typeof tokenizeMarkup> => tokenizeMarkup(markup);
  check('a quote opens a quoted value only after =', t('<a title=x"><img src=y>">').elements.map((e) => e.tag).join() === 'a,img');
  check('an unquoted value ends at whitespace or >', t('<a href=u b=c>').elements[0]?.attrs.map((a) => `${a.name}=${a.value}`).join() === 'href=u,b=c');
  check('a repeated name is kept in order and reported', (() => { const e = t('<meta content=a content=b>').elements[0]; return e?.attrs.length === 2 && e.duplicates.join() === 'content'; })());
  check('comments end at -->, --!>, and <!--> and <!---> are empty', t('<!--x--><a><!--y--!><b><!--><c><!---><d>').elements.map((e) => e.tag).join() === 'a,b,c,d');
  check('a comment hides its elements', t('<!-- <img src=x> --><p>').elements.map((e) => e.tag).join() === 'p');
  check('an unterminated tag, quote, comment and raw-text element are unreadable', ['<a href="x', '<a href=x', '<!-- x', '<script>x', '<style>x', '<p'].every((m) => t(m).unreadable > 0), ['<a href="x', '<a href=x', '<!-- x', '<script>x', '<style>x', '<p'].map((m) => t(m).unreadable));
  check('a script and a style body are reported raw', t('<script>a<b</script><style>p{}</style>').elements.filter((e) => e.body !== undefined).map((e) => e.body).join('|') === 'a<b|p{}');
  check('markup inside a raw-text element is still scanned as live (the conservative reading)', t('<textarea><img src=x></textarea>').elements.map((e) => e.tag).includes('img'));
  check('upper-case names are read', t('<IMG SRC=x>').elements[0]?.tag === 'img');
  // Offsets are never carried between a transformed copy and the original: bodies stay intact next to characters whose
  // lower-casing changes the length (U+0130 becomes two code points, U+212A is `k`) and ones it doesn't.
  for (const [label, odd] of [['U+0130', 'İ'], ['U+212A', 'K'], ['sharp s', 'ß'], ['astral', '\u{1d400}']] as const) {
    const lead = odd.repeat(500);
    const style = t(`${lead}<style>a{color:red}${odd}b{x:1}</style><p id=after>`);
    const script = t(`${lead}<script>var a="${odd}";</script><p id=after>`);
    const bodyOf = (m: ReturnType<typeof tokenizeMarkup>, tag: string): string | undefined => m.elements.find((e) => e.tag === tag)?.body;
    check(`${label} before and inside a style block: the body is intact`, bodyOf(style, 'style') === `a{color:red}${odd}b{x:1}` && style.elements.some((e) => e.tag === 'p'), bodyOf(style, 'style'));
    check(`${label} before and inside a script block: the body is intact`, bodyOf(script, 'script') === `var a="${odd}";` && script.elements.some((e) => e.tag === 'p'), bodyOf(script, 'script'));
    check(`${label} in an upper-case closing tag`, bodyOf(t(`${lead}<STYLE>a{}</STYLE ><p>`), 'style') === 'a{}' && bodyOf(t(`${lead}<script>x</SCRIPT\n><p>`), 'script') === 'x');
  }
  check('a closing tag is the name then whitespace, / or >: </scripts> is not one', t('<script>a</scripts>b</script>').elements[0]?.body === 'a</scripts>b');
  check('hosts after a length-changing character are read from the right offset', (() => { const hs = extractHosts(`${'\u0130'.repeat(40)} see https://evil.example/x and http://other.example/y`); return hs.join() === 'evil.example,other.example'; })());
  // Every search is one forward pass: a failed search is remembered, and nothing rescans the rest per token.
  const timed = (label: string, markup: string): void => {
    const begin = Date.now();
    const r = tokenizeMarkup(markup);
    const ms = Date.now() - begin;
    check(`${label} finish in time (${ms} ms)`, ms < 1000, ms);
    void r;
  };
  timed('100,000 short terminated comments', '<!--x-->'.repeat(100000));
  timed('100,000 comments ended by --!>', '<!--x--!>'.repeat(100000));
  timed('100,000 style openers with no closer', '<style>'.repeat(100000));
  timed('100,000 script openers and one closer', `${'<script>'.repeat(100000)}</script>`);
  timed('20,000 unterminated quoted values', '<a x="'.repeat(20000));
  timed('20,000 bogus comments', '<!x>'.repeat(20000));
  timed('20,000 end tags', '</a b="c">'.repeat(20000));
  timed('20,000 dash runs inside one comment', `<!--${'-'.repeat(40000)}x-->`);
  const start = Date.now();
  tokenizeMarkup('<a "'.repeat(20000) + '<script>'.repeat(5000) + '<!--'.repeat(5000));
  tokenizeMarkup('<a b='.repeat(30000));
  check(`hostile input is linear (${Date.now() - start} ms)`, Date.now() - start < 2000);
}

if (failures > 0) { console.error(`\nmarkup-tokenizer-harness: ${failures} failed`); process.exit(1); }
console.log('\nmarkup-tokenizer-harness: all checks passed');
