# The runtime `api`

Part of the shim-authoring guide (read `SKILL.md` first). Read this before writing a handler that uses `api`. The database members (`api.db`, remote connections) are in `references/databases.md`.

Handlers get `api`. Every call that can fail resolves `{ ok: false, error }` instead of
throwing — always branch on it and render a usable state.

**While previewing, handlers get a preview `api`, not the shim's.** `api.storage` reads and
writes a scratch bucket apart from the shim's saved data: what the shim already saved isn't
visible to the handler (read it with `inspect_storage`, `references/site-data.md`), and what a preview stores
never reaches the shim. That bucket is one per site, shared by every preview there (other
shims' and earlier sessions' too) and never cleared, so it may already hold keys — don't read
a value you didn't just write as evidence, and prefer keys unique to this shim.
`api.settings` has no values, `api.ai` calls are refused (below), and `api.db`,
`api.storage.pack`, `api.storage.global` and `api.shared` are absent. Handlers must render a
usable state in every one of those cases anyway, and say in your summary what you could only
verify after a commit.

**After `shim_commit`, the committed rules run on the session's tab with the shim's real
`api`**: `api.db`, its saved `api.storage` and settings (`api.ai` stays refused). So check
the data path in the same session: commit, `reload_page`, use the feature, then read what
landed with `query_db` / `inspect_storage` and look with `view_page`. Previewing again
puts the preview `api` back for the rules you change.

**`api.ai` is refused while your session is open.** On the session's tab, every `api.ai`
call from a previewed handler — and from the shim's committed rules there — resolves
`{ ok: false, error: "ai-unavailable-in-external-session" }`: Shim never spends the user's
key for your session. Make sure the handler renders that failure. The preview evidence (or
the next tool result) carries an `aiUnavailable` note when a handler called it. **The first
time, tell the user once, in these words:**

> Shim can't use your Claude Code subscription, so AI features in this shim won't run while Claude Code builds it. Once the session ends, reload the page in Shim (with an API key set) to see them work.

Don't repeat it.

- **`api.cleanup(fn)`** — teardown for side effects (`references/handlers.md`).
- **`api.onAnchorChange(fn)`** — `script` / `replace-root` handlers only: `fn()` runs (no
  arguments, at most once a frame) after the site changes what is inside the anchor
  (elements or text added or removed anywhere under it). Not for attribute changes, never for
  `fn`'s own synchronous writes or for writes inside your own returned DOM. Returns an
  unsubscribe function; torn down with the mount. Use it instead of a `MutationObserver`
  (`references/handlers.md`).
- **`api.origin`, `api.host`** — the page's origin and host, as strings.
- **`api.storage`** — per-shim, per-origin key/value: `get(key)` resolves the stored value
  itself (null when unset; never an `{ ok, value }` wrapper), `set(key, value)` (any JSON
  value) resolves the value, `delete(key)` a boolean, `list()` a `{ key: value }` object.
  Unlike the `{ ok }` calls, a failure rejects (as `api.settings` does): catch it. Use it
  for small state: toggles, "played" flags, a cache of per-item data so each item is
  fetched at most once.
  - **`api.storage.pack`** — the same four methods over a bucket every shim in the
    shim's pack shares. Present only while the shim is in a pack: guard
    `api.storage.pack &&` and treat an empty bucket as normal.
  - **`api.storage.global`** — on a global shim (one shim running on many sites), the
    same four methods over a store shared across all its sites. Present only on a
    global shim: guard `api.storage.global &&`.
- **`api.shared`** — on a global shim that declares shared functions, those functions,
  called as `api.shared.<name>(…)` (never destructured). Present only then: guard
  `api.shared &&`.

- **`api.settings`** — values the user supplies (API keys, preferences). Declare the fields
  in `settings`: `[{ "key": "openaiKey", "label": "OpenAI API key", "type": "secret",
  "required": true }]` (types `text | secret | number | boolean | select`; `select` needs
  `options`; optional `help`, `default`). Read with `await api.settings.get('openaiKey')`
  — `undefined` until the user fills it in, so render "add your key in Settings" — or all
  of them at once with `await api.settings.getAll()` (`{ key: value }` for every declared
  field). The schema travels with the shim; `secret` values never do, but non-secret
  values ride along when the user exports a pack — keep anything personal in a `secret`
  field (or in `api.storage`) rather than a `text`, `number`, `boolean` or `select` one.
  **A key for a service: declare where it is sent (`use`) and let Shim place it.** Give
  the `secret` field `"use": { "origin": "https://api.openai.com", "header":
  "Authorization", "format": "Bearer {}" }` — one exact https origin, written canonically
  (no path or trailing slash), and either one `header` or one `query` parameter
  (`"query": "key"`, only when the API takes the key in the URL), with a `format`
  holding one `{}` where the value goes. The handler then never reads the value
  (`api.settings.get` answers `true` once it is set) and names it on the request instead:
  `api.fetch(url, { secrets: ['openaiKey'] })`. Shim adds it to requests to that origin
  only, refuses a request that sets that header or parameter itself, follows no
  redirect, and redacts echoes of the key from the answer. The user approves each placed
  secret in the shim's settings after the commit, and again whenever the shim changes;
  until then the call answers `{ ok: false, error }`, so render a "turn it on in Settings"
  state. A field with `use` takes no `default`. This is the only secret form Shim for
  Chrome accepts (its vault places it); a global shim can't declare it yet. In a
  session no secret is ever sent: a preview reads it as unset and a preview's fetch
  naming `secrets` is refused, so preview the "turn it on in Settings" state.
- **`api.fetch(url, { method, headers, body })`** — a request from Shim's main process,
  outside the page's CSP and CORS: `{ ok, status, url, headers, text, truncated }` (no
  `.json()` — `JSON.parse(res.text)`). It sends no cookies, but it does send the headers
  you pass. For a third-party API authenticated by a key, use a placed secret (`secrets`,
  above) rather than reading the key and passing it yourself. Only for the site's own
  endpoints that need the user's logged-in session, use the page's
  `fetch(url, { credentials: 'include' })`. It **cannot reach the local network**: localhost,
  LAN addresses and hostnames resolving to private or link-local addresses answer
  `{ ok: false, error: 'blocked: …' }`. A preview makes the same real requests through
  the same broker and block, so it shows you that answer; don't build an integration
  with a local service on `api.fetch`. The body returned is capped at 5 MB (`truncated:
  true` past it) and a request gives up after 15 s. Bot-protected sites often answer a
  cookie-less, non-browser request with a 403 or a challenge page, so check `status` and
  the text before parsing; for the site's own public pages, the page's `fetch` (same
  origin) is the request the site expects. Such a fetch can still be sent off the site
  now and then (a sign-in single-sign-on bounce): it rejects with a CORS error that the
  console shows as `[site]`. Pass `redirect: 'manual'` and treat a `res.type` of
  `'opaqueredirect'` like a 5xx: wait, retry a few times, then give up on that item.
- **Declare the hosts `api.fetch` reaches.** A shim you author may fetch any public host,
  but a shared one is held to what it declares: its recipient's Shim refuses an undeclared
  host (`error: 'not-declared'`), asks them before the first call to a declared one
  (`'not-granted'` if they said no, `'no-decision'` if nobody answered), and stops a
  redirect to a host the shim didn't declare (`'redirect-not-granted'`). Whenever a handler
  fetches a host outside the site it runs on, add `"fetch:<host>"` to `permissions`
  (`"fetch:api.example.com"`, or `"fetch:*.example.com"` for every subdomain, never the apex).
  Lowercase hostname only: no scheme, port, path or bare `*`. The site itself and its
  subdomains need no entry. Lint warns on an undeclared literal host. A plain fetch to another site needs `fetch:<host>`; a fetch that names `secrets` is authorised by the secret's own placement and needs none. A global shim can't
  declare `fetch:` hosts yet, and Shim for Chrome doesn't enforce them.
- **`api.ai.complete({ prompt | messages, system?, model?, maxTokens? })`** — Claude, on the
  user's own Anthropic key, which the shim never sees: `{ ok, text }`. Requires
  `"permissions": ["ai"]`; the user grants it in Shim after the commit, and until then calls
  answer `{ ok: false }`. It spends the user's money: batch, cache in `api.storage`, never
  call it from a mutation-driven loop, and don't trigger AI features over and over while
  previewing. Tell the user in your summary that the feature needs their approval.
- **`api.onRouteChange(fn)`** — for `mount-route` pages (`references/handlers.md`) only. A `script`
  handler's `api` has no `onRouteChange`: to follow in-site navigation, see `references/handlers.md`.
- **`api.modules.invoke(id, fnPath, args)`** — for modules an `intercept` declared.

**Never hammer the site.** One request per row (a 100-call burst on mount) gets the user
rate-limited and their account throttled. Prefer fields already in a list response, cache
per item in `api.storage`, fetch lazily for what the user interacts with, and back off on
4xx/5xx instead of retrying. Every preview of a composition reloads its page, so a page
that caches nothing re-sends all its requests each time: Shim warns
(`requestWarnings`, `references/compositions.md`) when one site gets more than 20 requests in a minute or answers
like a rate limit (429, 503, or a 206 to a request that asked for no range). When you see
one, stop previewing against that site for a while and cache before you go on.

## Declaring the shape of your rows (`data`, op `set-data`)

A shim's rows are private unless it declares their shape. Declare one when a composition
the person grants this shim's data should read them: `"data": { "version": 1, "saved": {
"fields": { "url": { "type": "string" }, "note": { "type": "string", "optional": true } } } }`.
Field types: `string`, `number`, `boolean`, `list`, `object`. A row belongs to a collection by its
key, `<collection>/<id>`, and its value is an object that fits the fields exactly: once the
shape is declared, `api.storage.set` (or `api.storage.global.set` on a global shim) of such a key
that does not fit rejects with the reason, so write rows in that shape from the start. Keys
outside a declared collection stay private. A row already stored under a declared collection that fits the shape
becomes readable to a granted composition as soon as the declaration lands; rows that do not fit
are never shown to a reader.

The shape is shared identity (on a global shim it covers every site) and other code depends on
it, so change it only by raising `version`. Either add only optional fields or collections, or
add `"migrate": { "saved": { "rename": { "link": "url" }, "defaults": { "note": "" }, "drop": ["old"] } }`
for each collection you break; stored rows are rewritten with it, and a change that would leave
a stored row not fitting is refused at preview and commit with the reason. Restoring an older
version obeys the same rule. A session sees the shape but never another party's rows.
