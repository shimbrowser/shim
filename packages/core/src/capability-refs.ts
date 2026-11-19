// capability-refs — source-text scans for capability
// calls in authored code, shared by shim spec-lint (rule handlers) and the
// composition emit lint (composition script files) so both warn on exactly
// the same shapes. In @shimbrowser/core with spec-lint; the browser's
// composition lint imports it from here.
//
// Heuristics, not parses: a match inside a comment or string literal is a
// false positive, and a call with a non-literal argument (a variable, a
// template expression) is not matched at all. Callers therefore only ever
// WARN on these, never reject.

const API_AI_RE = /\bapi\s*\.\s*ai\b/;

// `api.db.connection("<name>")` / `('<name>')` — captures the literal name.
const API_DB_CONNECTION_RE = /\bapi\s*\.\s*db\s*\.\s*connection\s*\(\s*(['"])((?:(?!\1).)*)\1\s*\)/g;

// `api.fetch("<host>", …)` / `('<host>', …)` / `(`<host>`, …)` — captures a
// literal host (a template literal only when it has no substitution).
const API_FETCH_HOST_RE = /\bapi\s*\.\s*fetch\s*\(\s*(['"`])((?:(?!\1)[^$\\\n])*)\1\s*[,)]/g;

// Every literal host passed as api.fetch's first argument, in source order,
// repeats included.
export function apiFetchHosts(src: string): string[] {
  const hosts: string[] = [];
  for (const match of src.matchAll(API_FETCH_HOST_RE)) {
    const host = match[2] ?? '';
    if (host) hosts.push(host);
  }
  return hosts;
}

// Index just past a string, template or comment starting at `i`, or `i` when none starts there.
function skipLiteral(src: string, i: number): number {
  const c = src[i] ?? '';
  if (c === '/' && src[i + 1] === '/') {
    const nl = src.indexOf('\n', i);
    return nl < 0 ? src.length : nl;
  }
  if (c === '/' && src[i + 1] === '*') {
    const end = src.indexOf('*/', i + 2);
    return end < 0 ? src.length : end + 2;
  }
  if (c !== '"' && c !== "'" && c !== '`') return i;
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') j++;
    else if (src[j] === c) return j + 1;
  }
  return src.length;
}

// Whether the object literal starting at `open` (a `{`) has `secrets` as a key of its own: not in a
// nested value, string or comment. Shorthand (`{ secrets }`) and a quoted key count.
function objectHasTopLevelKey(src: string, open: number, key: string): boolean {
  let depth = 0;
  let atKey = false;
  for (let i = open; i < src.length; ) {
    const skipped = skipLiteral(src, i);
    const c = src[i] ?? '';
    if (skipped !== i) {
      if (depth === 1 && atKey && c !== '/' && src.slice(i + 1, skipped - 1) === key && /^\s*[:,}]/.test(src.slice(skipped))) return true;
      if (c !== '/') atKey = false;
      i = skipped;
      continue;
    }
    if (c === '{' || c === '(' || c === '[') {
      depth++;
      atKey = depth === 1;
    } else if (c === '}' || c === ')' || c === ']') {
      if (--depth === 0) return false;
    } else if (depth === 1 && c === ',') {
      atKey = true;
    } else if (depth === 1 && atKey && /[A-Za-z_$]/.test(c)) {
      const word = /^[A-Za-z_$][\w$]*/.exec(src.slice(i))?.[0] ?? c;
      if (word === key && /^\s*[:,}]/.test(src.slice(i + word.length))) return true;
      atKey = false;
      i += word.length;
      continue;
    } else if (depth === 1 && !/\s/.test(c)) {
      atKey = false;
    }
    i++;
  }
  return false;
}

// Whether the call's second argument is an object literal with a top-level `secrets` key. A second argument that
// is anything else (a variable, a spread, a call) is not recognised: the call reads as plain.
function secondArgNamesSecrets(src: string, from: number): boolean {
  let i = from;
  for (;;) {
    const skipped = skipLiteral(src, i);
    if (skipped !== i && (src[i] === '/')) { i = skipped; continue; }
    if (/\s/.test(src[i] ?? '')) { i++; continue; }
    break;
  }
  return src[i] === '{' && objectHasTopLevelKey(src, i, 'secrets');
}

// Every api.fetch call with a literal first argument, in source order, and whether its options object literal
// names `secrets` as a key (a placed-secret fetch, authorised by the secret's own placement rather than a fetch
// declaration). Options passed any other way read as plain.
export function apiFetchCalls(src: string): Array<{ host: string; namesSecrets: boolean }> {
  const out: Array<{ host: string; namesSecrets: boolean }> = [];
  for (const match of src.matchAll(API_FETCH_HOST_RE)) {
    const host = match[2] ?? '';
    if (!host) continue;
    const end = match.index + match[0].length;
    out.push({ host, namesSecrets: match[0].endsWith(',') && secondArgNamesSecrets(src, end) });
  }
  return out;
}

// Whether `host` appears in the source as a whole string literal — an
// api.fetch argument, or a constant the code passes along.
export function referencesHostLiteral(src: string, host: string): boolean {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(['"\`])${escaped}\\1`).test(src);
}

export function referencesApiAi(src: string): boolean {
  return API_AI_RE.test(src);
}

// Every literal connection name passed to api.db.connection(...), in source
// order, repeats included (one entry per call site).
export function apiDbConnectionNames(src: string): string[] {
  const names: string[] = [];
  for (const match of src.matchAll(API_DB_CONNECTION_RE)) {
    const name = match[2] ?? '';
    if (name) names.push(name);
  }
  return names;
}
