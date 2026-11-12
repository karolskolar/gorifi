# Security, auth and CSP — self-hosted fonts, GA-T3/T5/T8, invitation approve endpoint, module 07

> Moved verbatim out of `CLAUDE.md` on 2026-09-03 (it had grown to 153 KB). These are the full per-task learnings; the load-bearing rules are summarised in `CLAUDE.md` → Hard rules. **Append new learnings for this area HERE, and add only the one-line rule to `CLAUDE.md`.**

### ⚠ Brand webfonts are SELF-HOSTED, and the gate had no CSP at all (RD-DS-6, 2026-08-09)

The Podpultovka restyle shipped with a `<link>` to `fonts.googleapis.com` in
`frontend/index.html`. Production **and** staging nginx send
`style-src 'self' 'unsafe-inline'; font-src 'self' data:`, which blocks the Google
stylesheet **and** the `fonts.gstatic.com` woff2 files. Measured live on staging:
`document.fonts.size === 0`, one `style-src-elem` violation, and every screen rendering
in the `Inter, sans-serif` fallback. The whole 25-row restyle was verified in the wrong
typeface.

- **Fixed by self-hosting, never by relaxing the CSP.** `font-src 'self'` already permits
  it, so there is **no deploy-config change** — `frontend/public/fonts/*.woff2` (Vite
  copies `public/` to `dist/` verbatim, so `/fonts/x.woff2` is the runtime URL and it is
  **not** hashed or bundled) plus `frontend/src/fonts.css`, imported from `main.js`.
  `friends-theme.css` was deliberately **not** touched — it is a byte-for-byte design-canon
  port with a numbered adaptation list, and this belongs to none of it.
- ⚠ **`latin-ext` is a SEPARATE subset and is NOT optional.** `á é í ó ú ý ô` are `latin`
  (U+0000–00FF), but **`č š ž ľ ť ď ň ĺ ŕ` are U+0100–017F**. Ship only `latin` and every
  one of those falls back to another typeface **mid-word** — "Zrušiť", "Späť", "Prihlásiť",
  "Objednávky kolegov". Both subsets ship for all three families, with Google's
  `unicode-range` descriptors preserved verbatim so the browser still picks per character.
  Any future face added here needs both.
- Figtree is a **variable** font: Google emits five `@font-face` blocks (400–800) that all
  point at **one file per subset**. Kept verbatim — 17 rules, 9 files, ~118 KB. Darker
  Grotesque's `vietnamese` subset is kept too: `unicode-range` means it is never fetched by
  a Slovak UI, so it costs nothing at runtime.
- ⚠ **`document.fonts.check()` is not a valid probe** — it returned `true` on staging while
  zero faces were loaded (it answers "would this family be used", not "did the bytes
  arrive"). Use `FontFace.status === 'loaded'` or a rendered-width measurement.
- ⚠ **THE ROOT CAUSE IS THE GATE, NOT THE LINK: every e2e run in the whole effort went
  against Express on `localhost:3997`, which sends NO security headers.** The suite could
  not see a CSP failure of any kind. `e2e/tests/self-hosted-fonts.spec.js` closes it by
  standing up a throwaway static server over `frontend/dist` that sets
  `deploy/nginx-gorifi.conf`'s exact header, and asserting zero
  `securitypolicyviolation` events — **if that header ever changes, change the copy in the
  spec too.** Verified non-vacuous — reverted to the pre-fix build, 4 of its tests fail.
- ⚠ **The same CSP was blocking a SECOND asset, and the first version of this entry
  overstated the sweep that should have caught it.** `InviteRegister.vue` loaded the
  Goriffee logo from `https://www.goriffee.com/...png`, which `img-src 'self' data:`
  blocks — a broken logo on the **public** registration page. (That URL also 404s
  upstream now, so it was dead twice over; the replacement is the brand's current
  official mark, self-hosted at `frontend/public/goriffee-logo.svg`. ⚠ Its colour
  treatment differs from the retired PNG — white wordmark on a black plate — and is
  **pending design sign-off**.) The spec's "zero non-same-origin requests" assertion only
  ever visited `/`, so it could not have caught it. It now sweeps **`/`, `/invite/:code`
  and `/g/:token`** — every public unauthenticated route that renders its own chrome —
  which is what makes "this catches the next CDN link somebody adds, font or not" a true
  claim rather than an aspiration. **Any new public route must be added to that list**; an
  authenticated one is covered for chrome by its own spec. `revolut.me` in
  `FriendOrder.vue`/`PaymentModal.vue` is deliberately out of scope: those are `<a href>`
  navigations, not subresource fetches, so no CSP directive applies and nothing is
  requested until the user clicks.
- Residual, not introduced here: `friends-theme.css:207` `.pimg .lbl` asks for `'Anton'`,
  which was never loaded by any `<link>` and is not self-hosted either. RD-FO-2 made `.lbl`
  unreachable (the no-photo `.pimg` is a bare frame), so it is dead, not broken.
- Nginx caching was left alone: `/fonts/` falls through to `location /`, so it gets
  ETag/Last-Modified 304s rather than `/assets`' `expires 1y; immutable`. Deliberate — the
  filenames are **not** content-hashed, so `immutable` would pin a stale face forever if the
  subsets are ever refreshed from Google.


### ⚠⚠ GA-T8 — `await` in a handler BREAKS the `instances: 1` atomicity assumption (2026-08-17)

The standing concurrency note says non-transactional check-then-write is safe because
`deploy/ecosystem.config.cjs` sets `instances: 1` **and the handlers are fully
synchronous** (better-sqlite3). Module 10 is the first code to put an `await` — a network
call to Google — **between a uniqueness check and its INSERT**, and that second clause is
what the safety actually rested on. It no longer holds anywhere an `await` appears.

`POST /api/invitations/register` is the first instance: request A carrying a Google token
yields at `verifyGoogleIdToken`, request B passes the same phone dedupe during that
window and inserts, and A's INSERT then hits `idx_invitations_phone_pending` and falls
into the generic catch — **500 on a public endpoint whose contract is a 409.** No bad row
is written (the index holds); the failure is the wrong status and a stack in the log.

- **The fix is BOTH layers, and neither alone is enough.** Re-run the check immediately
  before the INSERT inside the async branch (keeps the synchronous path untouched), **and**
  translate `SQLITE_CONSTRAINT*` + the exact index message into the same 409 — the GSO-T10
  pattern, which is also the layer that survives a future PM2 cluster.
- ⚠ **Match on `code.startsWith('SQLITE_CONSTRAINT')` PLUS the exact message**, never a
  bare `/UNIQUE/i` — a future index on the same table would otherwise start answering 409
  for the wrong reason.
- ⚠ **`node:sqlite` and `better-sqlite3` report DIFFERENT error codes for the same
  violation** (`ERR_SQLITE_ERROR` vs `SQLITE_CONSTRAINT_UNIQUE`). The e2e helpers use
  `node:sqlite`; the routes use better-sqlite3. **A probe written against the test driver
  will "pass" while proving nothing about the route.** Verify a constraint-translation
  guard against the driver the route actually loads.
- ⚠ The window is **unreachable over HTTP in this suite** — only `TEST:` tokens verify and
  they resolve in a microtask, which never yields to another request. So it is provable
  only by a direct probe, and a green suite says nothing about it.
- **Rule going forward:** any handler that gains an `await` must be re-read for
  check-then-write pairs that were previously atomic by virtue of being synchronous.
  GA-T4/T5/T7 added `await`s to handlers with no such pair; that was luck, not design.

### ⚠ GA-T5 — shared-password mode is a credential-planting surface (2026-08-16)

`PUT /api/friends/:id/google-link` carries a **modern-mode guard** (409
`field:'auth_mode'`). It is not decoration and it is not symmetry with the login route —
without it, **two requests using only the office-wide shared password plant an
attacker-controlled Google credential on any friend's row**, reproduced live:

```
POST /api/friends/auth {password: <shared>, friendId: <victim>}  → 200, Bearer token
PUT  /api/friends/<victim>/google-link {id_token: <attacker's>}  → 200, google_sub planted
```

The legacy dropdown login mints a per-friend session for **anybody** from the shared
password alone (`friends.js:226`), so `requireFriendOwner` + a resolved-identity gate stop
only the ONE-request (`X-Friends-Password`) form. The planted link is inert while legacy —
then becomes a **permanent alternative credential the moment `auth_mode` flips to modern**,
surviving the victim's own password change, which no other legacy primitive does. The
migration window does not cover it, because the blast radius outlives the window (the
UC-FC-009 reasoning at `friends.js:967-990`).

- ⚠ **Any future route that writes a CREDENTIAL needs this guard**, not just an ownership
  guard. Ownership is meaningless while a shared password can mint anyone's session.
- ⚠ **Recorded residual:** the same two-request form still reaches **unlink** and
  **prompt-dismiss** in legacy mode. Neither plants a credential (sever a login method,
  silence a prompt — both recoverable, and in legacy nobody logs in via Google anyway), and
  §UC-GA-004 mandates no mode guard on either. Revisit if either gains destructive weight.
- ⚠ `requireFriendOwner` returns `{friendId: null}` for bare shared-password auth whenever
  `auth_mode !== 'modern'` — **the spec's "guarded … with a RESOLVED friendId" describes a
  guard that does not exist.** `friends.js:398/745/958`, `subscriptions.js:10,21` and
  `transactions.js:55` share the hole; all read or write self-correcting data, which is why
  only the contact half of `PATCH /:id/profile` was hardened before.
- ⚠ **The app-level 409 pre-check is load-bearing independently of `instances: 1`:**
  `schema.js:663-667` creates `idx_friends_google_sub` inside a **swallowing** try/catch, so
  on any DB where creation ever failed the pre-check is the ONLY defence. The two layers are
  HTTP-**indistinguishable** (deleting the pre-check leaves every HTTP test green — the
  single-statement UPDATE rolls back atomically), so layer 2 is provable only by calling
  `writeGoogleLink()` directly against a real migrated DB.
- The 409 body is frozen at `{error, field}` and names **no** friend — id, name, uid, email
  and sub are all asserted absent, or linking becomes a friend-table enumeration oracle.

### ⚠ GA-T3 — the ONE sanctioned CSP exception, and the THIRD policy copy (2026-08-16)

Google Identity Services needs four **scoped** path sources. They are added to
`script-src` / `style-src` / `connect-src` and a **new** `frame-src`, per Google's current
docs (`developers.google.com/identity/gsi/web/guides/get-google-api-clientid`, §CSP —
the older `/guides/csp` URL is stale). **Nothing else is relaxed**: `font-src 'self' data:`
and `img-src 'self' data:` are byte-identical to RD-DS-6. Fixing a CSP problem by
loosening is still forbidden; this is the one exception and it stays minimal.

- ⚠ **THE POLICY LIVES IN THREE FILES, NOT TWO.** `deploy/nginx-gorifi.conf` (3 lines),
  `deploy/nginx-gorifi-staging.conf` (3), **and `docs/deploy/nginx-proxy-manager.md`**
  (report-only). That third one is the dangerous one: NPM is a real hop in front of
  **both** prod and staging, and the runbook's own Notes tell the operator to promote it
  from `-Report-Only` to enforcing. Promoting the pre-GIS version would have killed
  Google sign-in in production — the RD-DS-6 failure mode exactly, invisible to every
  gate. All seven lines are now machine-checked: `self-hosted-fonts.spec.js` reads all
  three files off disk and string-equals every line against `PROD_CSP`, so drift in
  either direction reddens and names the file.
- ⚠ **The residual is what an operator PASTED into NPM's web UI** — that lives in a
  database on the proxy host, not the repo, and no suite can reach it. The manual check
  is `docs/deploy/nginx-proxy-manager.md` §2b's `curl -sI … | grep -i content-security`.
- ⚠ **`frame-src` is a NEW directive and it REPLACES the `default-src 'self'` fallback**,
  so **same-origin iframes are now blocked too**. Free today (the app renders none — the
  only `'iframe'` token in `frontend/src` is `NeoModal.vue`'s focus-trap selector), and
  pinned by a test, so the day someone legitimately needs one they get a red test rather
  than a blank frame. Add `'self'` to all three copies if that day comes.
- **`frontend/src/lib/gis.js` is the ONE home for GIS script loading** — never
  `index.html`, never guest routes. Idempotent, dedupes concurrent callers onto one
  promise and one tag, **times out rather than hanging** (a blocked Google must degrade
  to the password form), clears itself after failure so a retry works, and **resolves
  `null` when `googleClientId` is null** so call sites need no separate guard. It does
  NOT call `initialize()`. ⚠ Options apply only to the call that *starts* the load.
- Route sweep: `accounts.google.com` allowed on `/` and `/invite/:code` **only**;
  **`/g/:token` and `/magic/:token` stay at ZERO external requests**. Nothing imports the
  loader yet and *that zero is asserted*, so GA-T4 turning it on is a loud, self-
  describing failure rather than a silent drift.
- ⚠ **Use `BASE_URL=http://localhost:3997`, never the IP.** `CORS_ORIGIN` allows
  `localhost` but not `127.0.0.1`, and the built `index.html` loads its assets with
  `crossorigin` — so the IP gives a **500 on the stylesheet** and `document.fonts.size
  === 0`, which reads exactly like a font regression.
- For a future hardening pass: Google wants `Referrer-Policy:
  strict-origin-when-cross-origin` (both confs already send it), and if anyone ever adds
  `Cross-Origin-Opener-Policy` it **must** be `same-origin-allow-popups` or the GIS popup
  goes blank. None is sent today.


### ⚠ `POST /api/invitations/:id/approve` — two invariants no test can hold (IA-T3, 2026-08-13)

The approve endpoint (module 07) converts a pending invitation into a friend **with a
working login** in ONE `better-sqlite3` transaction. Two of its properties are
**structural, not behavioural — a refactor can break either with the ENTIRE SUITE
GREEN**, so they live here:

1. **bcrypt `hashPassword()`, both collision-retry loops and `getPlaceholderCycleId()`
   run OUTSIDE the transaction.** better-sqlite3 transactions are synchronous and
   bcrypt is ~62 ms of CPU (measured over 9 approvals: 61.8–64.7 ms hashing, then a
   **0.13–0.21 ms** transaction — the tx holds the write lock ~400× shorter than the
   hashing it follows). Moving `hashPassword` into the `db.transaction` callback is
   undetectable by any test in this repo.
2. **Exactly TWO writes inside the transaction** — INSERT friend, UPDATE invitation.
   Nothing else may join them.

Same class as the standing `instances: 1` concurrency caveat. The comment at
`invitations.js:326` is the only in-code guard.

Also load-bearing, and each proved rather than assumed:
- ⚠ **The `SQLITE_CONSTRAINT` → 409 translation is real, not decorative.** Deleting
  the app-level `isUsernameTaken` check leaves the suite **15/15 green** — the UNIQUE
  index catches it and the catch produces the identical `409 field:'username'`. The
  regex matches better-sqlite3's actual `UNIQUE constraint failed: friends.username`;
  a `friends.uid` collision correctly falls through to 500.
- ⚠ **THREE deliberate non-writes**, each a rule with a reason: **no
  `friend_subscriptions` row** (no rows = sees everything, so an invited friend starts
  UNFILTERED — deliberately diverging from onboarding's bakery auto-subscribe), **no
  session mint** (the friend logs in themselves), **no `transactions` row** (creation
  is not a financial event — the GSO-T6 lesson). All three are asserted as zero rows
  and mutation-verified, with a non-vacuity test proving onboarding DOES create
  `['bakery']` in the same run.
- ⚠ **The temp password is UPPERCASE-ONLY** (`randomCode(12)` over the unambiguous
  alphabet) and `friends.js:35` lowercases **only the username, never the password** —
  which is exactly why it authenticates unmangled. Do not "normalise" the password.
- The plaintext exists in **exactly one place repo-wide** outside `schema.js`: the 201
  body. Never persisted, never logged (error paths log `e.message` only). The 201
  friend object is hand-picked and pinned by an exact-keys assertion PLUS a raw-text
  regex for `invite_code|access_token|password_hash`, so a later `SELECT *` fails loudly.
- **`requireAdmin` is PER-ROUTE.** `routes/invitations.js` is a MIXED mount — public
  `/code/:code` + `/register`, admin for the rest. Wrapping the mount breaks the public
  registration flow.

### Module 07 — invitation → friend WITH a login (IA-T1..T5, 2026-08-13)

The reported bug: the "Nový priateľ" modal's `Prihlasovacie meno *` field wrote
`friends.name` and `POST /api/friends` set no credentials, so approving an invitation
produced a friend who **could not log in** (the "Prihlásenie" column showed `-`). Spec:
`docs/specification/07-invitation-approval.md`; backlog rows in `PROGRESS.md` §5.

The shipped flow: applicant optionally requests a username on `/invite/:code` →
admin clicks "Vytvoriť" → **approval dialog** (username prefilled from the request or a
slugify of the name, editable note) → `POST /api/invitations/:id/approve` creates the
friend with a generated temp password and `must_change_password = 1` → the dialog shows
the credentials with a copy button → the friend logs in and is forced to set their own
password. **No email** — the copy button is the whole delivery mechanism (SMTP is a
recorded phase-2 follow-up).

⚠ **Two UI hazards this module discovered, both fixed, both worth not reintroducing:**
- **`@keyup.enter` on an input inside a dialog opened by an Enter keypress fires on
  open.** The browser's native "Enter activates a focused button" delivers `keydown` to
  the BUTTON, Radix synchronously focuses the dialog's first input, and the **keyup half
  of that same physical press** lands on the input. On the approval dialog this silently
  approved before the admin saw anything — minting an account and a one-time password
  nobody read. Use **`@keydown.enter`** (structurally cannot see a keyup targeting
  another element) plus an **`event.repeat` guard** (auto-repeat delivers genuine
  keydowns to the newly focused input ~500 ms later).
- **A one-time secret on screen needs a route-leave guard.** Browser Back unmounted the
  dialog and destroyed an uncopied temp password with no warning. `onBeforeRouteLeave` +
  `confirm()` while `approveResult` is set. Reload is deliberately unguarded.

⚠ **e2e harness traps recorded here because they cost real time:**
- **There is exactly ONE admin token app-wide** (`admin.js` does `INSERT OR REPLACE …
  'admin_token'`), so a UI admin login **invalidates** a token minted earlier by an API
  `beforeAll`. Any spec mixing `loginAsAdminUI(page)` with API `admin()` calls must adopt
  the browser's token (`localStorage.getItem('adminToken')`).
- **A back-navigation test cannot use `page.goto` to reach the page** — backing out of a
  document-loaded entry is a real document navigation that a vue-router guard never
  sees, so the test passes for the wrong reason. Navigate in-SPA instead.



### FUP-T19 — `POST /api/admin/logout` was an unauthenticated denial of the admin surface (2026-09-19)

`router.post('/logout', …)` deleted the `settings('admin_token')` row **unconditionally**.
There is exactly ONE admin token app-wide, so any anonymous caller could end the admin's
session, and a loop of anonymous POSTs could keep the admin permanently logged out —
indistinguishable from a bug. It leaked nothing and granted nothing: a **denial**, not an
escalation. Surfaced by GA-T10's review (that row's "ONE admin token app-wide" reasoning
makes it visible), pre-existing since Phase 1.

**The shape that shipped, and why it is not `requireAdmin`.** The route stays **PUBLIC**
and keeps answering a byte-identical idempotent `{ success: true }` 200; it deletes the
row only when the caller presents the **current** token, read exactly as the middleware
reads it (`req.headers['x-admin-token']` through the shared `isValidAdminToken`, expiry
check included, so the two cannot drift). A 401 would have been the obvious fix and would
have been wrong: **four** admin views carry the same three-line `logout()`
(`AdminDashboard.vue:173`, `AdminFriends.vue:279`, `AdminCatalog.vue:812`,
`AdminBakeryProducts.vue:193`) and **not one has a try/catch**, while `api.js`'s
`request()` throws on a non-ok response — a 401 would abort before
`localStorage.removeItem('adminToken')` and before the redirect, leaving an admin holding
a **stale** token stuck on a dead dashboard with no way to log out. Stale tokens are
routine since module 10: `POST /api/admin/google-login` mints and **rotates** the same
single row, so a second browser holding the previous token is exactly that case. The
idempotent 200 (the GSO-T5 convergence idiom, as on the guest DELETE) closes the denial
**and** lets the stale client finish its own cleanup. **Frontend-free**: `request()`
already attaches `X-Admin-Token` on every call, so no caller changed — and because the
route binds no body, the unbindable-body-shape family cannot reach it.

⚠ **It must NOT join `ADMIN_ENDPOINTS`** in `api-security.spec.js` — that sweep asserts
401-without-a-token and this route deliberately answers 200 to everyone, so listing it
would pin the opposite of its contract. The standing rule is "every new **guarded** admin
route joins the sweep", so the omission needs a reason on record: it is written at the
route itself, and the route's real invariant (the **effect**, not the status code) is
pinned in two `FUP-T19` describes at the bottom of `api-security.spec.js`.

⚠ **Testing a route that destroys the app-wide token.** The two NON-destructive cases
(anonymous caller, stale/garbage token → 200 with the session provably still usable) run
against whatever `BASE_URL` points at. The destructive one (current token → row gone →
next admin call 401 → a second logout still 200 → a fresh login recovers) runs on a
**throwaway backend** (`startBackend`, self-skipping without the backend source), so the
gate's single admin session can never be left destroyed for the next spec file. The
session row is read straight out of the DB there, which is what makes the two no-op cases
non-vacuous: they are proven by the row surviving, not by a status code.

### FUP-T19 item 2 — a corrupt `admin_google_subs` was silently destroyed by the next write

`readAdminGoogleSubs()` treats an unparsable allowlist as EMPTY (correct — it fails
closed), but `writeAdminGoogleSubs()` then `INSERT OR REPLACE`d straight over it,
destroying entries a human could have salvaged from truncated JSON.

- The raw value is now **parked byte-for-byte** under the sibling settings key
  `admin_google_subs_corrupt` **before** the overwrite. `settings` is a key-value table
  (`key TEXT PRIMARY KEY, value TEXT NOT NULL`), so no migration.
- **Parking happens only when the read discards the value WHOLE** — `JSON.parse` throws,
  or the parse result is not an array. A well-formed array whose individual members the
  read's filter drops is **not** parked: the read salvaged everything salvageable and
  showed it to the admin, so the write that follows is a decision taken over what they
  saw. Parking those too would file a "corruption" on ordinary edits and the slot would
  stop meaning anything.
- **A parked value is never clobbered.** The slot holds the OLDEST unsalvageable copy: a
  second corruption arriving while the first is still parked means nobody has looked yet,
  so overwriting would destroy the only salvageable copy. The newer value is logged
  (bounded) and dropped; clearing the slot is a human's decision, taken in the database.
- Both the read-site `console.error` and the two write-site lines carry a **bounded**
  200-char excerpt plus the value's length (the FUP-T3/FUP-T7 log rule) — the read line
  runs on every settings-page load, so an unbounded dump would be its own flood.
- ⚠ `DELETE /api/admin/google-allowlist` writes **unconditionally** (it is idempotent when
  nothing matched), so it parks too — an admin revoking an address they can no longer see
  would otherwise wipe the evidence. Both halves are pinned in `google-auth.spec.js`.

⚠ **`POST /api/admin/logout` carries NO rate limiter, deliberately** (FUP-T19 review).
`authLimiter` is a per-IP bucket shared with `/login` and `/google-login`, so a flood of
anonymous logouts would spend the office's NAT budget and lock the admin out of **logging
in** — the failure mode the five-bucket split exists to prevent, and the exact inversion
of the denial this row fixed. A sixth bucket buys nothing: without the current token the
handler is a pure no-op doing strictly less work than before, and it answers
byte-identically either way, so there is no oracle to meter. Recorded at the route too.

⚠ **`/api/admin` has SEVEN unguarded routes**, not the five the old sweep comment listed:
`GET /setup-status` (:367), `POST /setup` (:373), `POST /login` (:393), `POST /verify`
(:423), `POST /logout` (:480), `GET /payment-settings` (:503), `POST /google-login`
(:333). `POST /setup` is public but **self-limiting** — it 400s `Admin uz je nastaveny`
once `settings('admin_password')` exists — which is why it is not a hole. The
enumeration in `api-security.spec.js` is now exhaustive: it is the comment a reader
trusts when deciding whether an absent route is an oversight.

Two known, untouched behaviours recorded so they are not rediscovered as bugs:
`POST /api/admin/verify` is public, unrated and distinguishes `{valid:true}` from 401 —
a pre-existing token oracle, the natural companion to a future "bound the admin-token
check surface" row; and a stale-token admin's own logout now leaves a dead `admin_token`
row until it expires or the next login overwrites it (harmless — the expiry check
already rejects it).

### ⚠ GA-T11 — the FIRST password: `POST /api/friends/:id/set-password` (2026-09-19)

**The gap.** `hasCredentials` gates the CHANGE-password fold in the profile modal, so a
friend whose `password_hash` is NULL saw **no password control at all**;
`needsCredentialSetup` fires only in transition mode, and the forced gate only when an
admin reset a password that already exists. GA-T4 found it, GA-T7 could not close it
(the fix is a backend route with its own security review), and the absence was pinned in
`google-auth.spec.js` with "delete this when the follow-up row lands" — this row.

**Why neither existing route fits, and the two reasons are different.**
`PUT /:id/change-password` answers **400** `Nemáte nastavené osobné heslo` for exactly
this friend. `POST /:id/setup-credentials` would **not** refuse them (its 409 needs
`password_hash` **AND** `username`) — the mismatch is **security**: that route serves the
TRANSITION-mode flow, i.e. it runs by definition while `auth_mode` is not modern, so it
cannot carry the modern-mode guard without breaking the one flow it exists for. Adding
the guard there is the obvious simplification and it is wrong.

**⚠ THE MEASURED REACHABILITY FINDING — it decided the route's shape.** Every
modern-mode session mint was walked, against a real server, not just read:

| mint | can it produce `hasCredentials: false`? |
|---|---|
| `POST /friends/auth` personal | no — needs `username` + `password_hash` |
| `POST /friends/auth` shared | no — 401 in modern mode |
| `POST /magic-link/redeem` | no — `magic-link.js:130,337` require `password_hash` |
| `POST /onboarding/:token` | no — always writes BOTH columns |
| 07 approval (incl. GA-T9 Google) | no — the INSERT always writes `username`, `password_hash`, `must_change_password = 1` |
| a session minted before a mode flip | **no — `PUT /api/admin/settings` DELETEs every `friend_sessions` row on a mode change** (`admin.js:556`; measured: the legacy token 401s straight after the flip) |
| `POST /friends/auth/google` | **yes** — it needs `google_sub` and nothing else |

So the ONE modern-mode session a credential-less friend can hold is a **Google login**,
and a password-only route would therefore refuse 100 % of the friends who can reach the
screen — hence the optional `username`.

⚠ **CORRECTED BY THIS ROW'S SECURITY REVIEW — the first draft of this finding claimed
"nothing that leaves `password_hash` NULL ever writes a `username`", and that is FALSE.**
`PUT /api/friends/:id/admin-username` (`friends.js:1679`) runs `UPDATE friends SET
username = ? WHERE id = ?` and never touches `password_hash`, so an admin can hand a
password-less friend a username. It is the ONLY counterexample — every `UPDATE friends
SET` and `INSERT INTO friends` in `backend/src` was walked to confirm it, and the admin
PATCH's allow-list is name/display_name/active/phone/email only (WA-T1 later added whatsapp_opt_in + the
derived phone_e164 — still no username). The code was always
right (the branch is `if (username == null)`) and `first-password.spec.js` builds
exactly that row through `giveUsername()`, i.e. through that admin route — **the test
was already proving the sentence wrong.** ⚠ Why it mattered enough to chase into six
files: that sentence was the stated justification for the guard, so a reader taking it
at face value could delete the branch as dead code and reintroduce a portal-side rename
on a credential route — the decision FUP-T20 took against. The true form is: `username`
may be non-NULL on such a row, which is exactly why a supplied one is honoured **only
while NULL** and **never** as a rename. Documentation discipline in practice: a claim
repeated in six places is six places to correct, and the e2e was the honest witness.
⚠ Today that `google_sub` can only come from a migration/restore or an operator (the
link route demands a modern session first, and approval mints a password), so the state
is currently constructed, not walked into — but it is one admin-side "link Google" row
away from routine, and the e2e harness already constructs it.

**The route.** Owner gate (`requireGoogleLinkOwner`, its fourth caller) → modern-mode
409 `field: 'auth_mode'` → 404 → **409** `Heslo je už nastavené…` (409, not 400: the
body is fine and the caller is authorised; it conflicts with account STATE, and without
it this would be a password change with no `currentPassword` proof) → username
(400 `field: 'username'` / 409 taken) → FUP-T11 type guard → bcrypt **outside** the
transaction → one UPDATE + `invalidateLoginTokens` inside → `invalidateFriendSessions`
+ re-mint carrying the presenting session's expiry, `via` NULL (`change-password`'s
ending, copied — and the re-mint is not optional: the invalidate deletes the very token
the request presented).

- ⚠ **The modern-mode guard is the load-bearing control, not the ownership check**
  (GA-T5's finding, re-verified): in legacy/transition mode `POST /friends/auth` with
  `{password: <shared>, friendId: <anyone>}` mints a session that IS the victim's
  resolved identity, so every ownership check downstream passes. The e2e asserts the
  409 **with a perfectly resolved owner**, in legacy AND transition, and re-reads the
  row. The guard sits AFTER the owner gate so an anonymous caller still gets the uniform
  401 the `api-security.spec.js` sweep asserts (the route joined
  `FRIEND_IDENTITY_ENDPOINTS`, not `ADMIN_ENDPOINTS` — an admin token must not mint a
  friend a credential here; `PUT /:id/reset-password` is the admin path and it raises
  `must_change_password`).
- ⚠ **No rate limiter, deliberately** (§UC-GA-013's one-sentence rule): the route
  verifies nothing attacker-suppliable — it demands the friend's own session, minted
  behind `authLimiter` — so there is no secret to probe. Both siblings hash a password
  with no limiter for the same reason. The five buckets stay five.
- ⚠ **No `await` anywhere in the handler**, which is what keeps the check-then-write
  atomic under `instances: 1`; the `SQLITE_CONSTRAINT`→409 translation on
  `idx_friends_username` is the GSO-T10 second layer for PM2 cluster mode. Adding an
  await later re-opens both races.

**Frontend** (`FriendPortalSession.vue`): a fold labelled **`Nastaviť heslo`** (never
"Zmeniť heslo" — the deleted pin was written on `/heslo/i` precisely so it would catch
that difference), gated on `props.friend?.hasCredentials === false && authMode ===
'modern'`. ⚠ **Strict `=== false`**, the `googlePromptEligible` trap again: the field is
ABSENT until the profile fetch lands, and `!undefined` would offer a first-password form
to a friend who has a good password and whose every submit the server would 409. The
username input renders only when `friends.username` is missing, `maxlength="30"` mirrors
`validateUsername`. Success emits `token` (or the friend is logged out by succeeding)
then `friend-merged` with `hasCredentials: true`, so the change-password fold replaces
it in place with no reload.

**Left open, deliberately, and none is a placeholder:**
0. ⚠ **The GA-T7 unlink warning and the new fold are on screen TOGETHER** — a
   contradiction the friend can see, not a stale sentence (the framing this row's review
   sharpened). The warning is gated on `googleNoPassword` =
   `googleUnlinkWarned || hasCredentials === false` (`FriendPortalSession.vue:2170`,
   `:2204`), which is **exactly** the population that now also gets "Nastaviť heslo" in
   the same open modal: it says *"…kým vám správca nenastaví nové heslo"* one section
   above a button that sets one. Neither half is false (the warning describes doing
   nothing; the fold survives the unlink, so the session is recoverable either way), and
   the copy is **product-owner text pinned in three e2e places** — so it ships unchanged
   until a new sentence is signed. Tell the product owner the two appear together, not
   that one is out of date. Likely fix: point the warning at the fold, not at the admin.
1. **Legacy mode still has no answer.** A credential-less friend on a legacy deployment
   can log in (shared password + dropdown) and still has no way to a personal password —
   and the modern-mode guard is exactly why they must not. `setup-credentials` +
   transition mode is the specced migration path; the real fix is finishing the
   migration (`auth_mode=modern`), which is already an open follow-up.
2. **Transition mode's dialog is dismissible** (`@close="showCredentialSetup = false"`),
   so a friend who closes it has no way back that session. Same guard, same reasoning;
   re-opening it from the profile would be an additive UI row, not a new route.

## §trust-proxy — 2026-09-30: every friend shared ONE login rate-limit bucket

**Report.** A friend got „Príliš veľa pokusov, skúste to neskôr" on the login card on the day
the October round opened.

**Cause.** The production chain is Nginx Proxy Manager (TLS, `192.168.100.103`) → the LXC's
nginx → Node on `127.0.0.1:3000`. Each hop appends to `X-Forwarded-For`, so Node receives
`<client>, 192.168.100.103`. `index.js` had `app.set('trust proxy', 1)` (SEC-F2, written for one
proxy), so `req.ip` — the key of all five limiters — was NPM's address for EVERY visitor. The
LXC nginx access log shows only `192.168.100.103` as the client. That day saw 67 `/api/friends/auth`
calls between 11:00 and 13:00 and 15 × 429: 20 logins per 15 min across the whole circle.

**Proof (read-only except one throw-away attempt each).** On the server:
`curl -H 'X-Forwarded-For: 203.0.113.7, 192.168.100.103' -X POST -d '{}' localhost:3000/api/friends/auth`
→ `429`, `RateLimit: remaining=0` for a client that had never called; the same with
`X-Forwarded-For: 203.0.113.7` → `401`, `remaining=19`.

**Fix.** `trust proxy` = `TRUST_PROXY_HOPS || 2`. The two trusted entries are the ones the
proxies append, so a client-forged leftmost entry is ignored (`true` would have trusted it).
Node binds 127.0.0.1 only, so nothing reaches it without passing the LXC nginx; a LAN client
talking to that nginx directly (bypassing NPM) can still forge one hop — the same exposure as before.
Staging runs the same chain. Local dev / e2e hit Node directly with no header, so `req.ip` stays the
socket address.

**Pinned** by `e2e/tests/rate-limit-proxy-hops.spec.js`: it replays NPM's header against the gate
server and reads `RateLimit: remaining=` instead of waiting for a 429, so it runs at the full-suite
maxima. With `TRUST_PROXY_HOPS=1` the „separate buckets" test fails (measured); the forged-entry test
guards against `true`.

## §session-cookie — 2026-10-07: the friend session survives a wiped localStorage

**Report (PO, iPhone).** „Login sa mi stále neukladá a keď sa prihlásim po pár dňoch musím opäť
vypĺňať meno/heslo alebo Google účet."

**Measured.** The PO's account (Lego, id 29, Google-linked) held SIX live server sessions, every one
a 60-day Google horizon (`auth/google` always mints 60 days). The server never lost them — the
BROWSER did, two ways:
1. **Two origins.** Google logins came from `www.podpultovka.biz` (29.9.), `podpultovka.biz` (30.9.)
   and `www.` again (7.10.). localStorage is per ORIGIN, and iOS Safari hides „www." in the address
   bar, so the friend cannot see which one they are on. 56 of ~350 recent Referers were www.
2. **iOS Safari ITP** deletes all script-writable storage of a site after 7 days of browsing
   without visiting it. 29.9. 20:39 → 7.10. 04:37 is 7.3 days; rounds are monthly, so most iPhone
   friends meet this every round.

**Fix 1 — one origin.** `deploy/nginx-gorifi.conf`: `www.podpultovka.biz` is its own `server` block
answering `301 https://podpultovka.biz$request_uri` (NPM forwards the Host). It carries no
`add_header`, so `self-hosted-fonts.spec.js`'s „3 CSP lines per conf" count is unchanged.
(`gorifi.skolar.sk` is still served as a separate origin — not redirected, nobody uses it.)

**Fix 2 — a server-set cookie as the ITP-proof backup.** Every session MINT that answers with a token
also sets `pp_session=<the same token>; Path=/api/friends/session; Max-Age=<the row's horizon>;
HttpOnly; Secure; SameSite=Lax` — `setSessionCookie(res, session)` in `middleware/friend-auth.js`,
called at all EIGHT mint sites: `/auth` (personal + shared-password), `/auth/google`,
`setup-credentials`, `change-password`, `set-password` (the three re-mints carry the horizon),
magic-link redemption and onboarding. A cookie set by the SERVER is not capped by ITP.
- `POST /api/friends/session/restore` reads ONLY that cookie and answers the still-valid row as
  `{friend:{id,name,uid}, token, expiresAt}` — the SAME token, nothing minted, so a revoked row
  (password change/reset, logout) cannot come back. ⚠ A restore is NOT a login: none of the login
  fields (`explainer_seen_at`, `mustChangePassword`, Google prompt) — the client takes its existing
  restore path, which opens no gate (pinned: key set exactly `expiresAt, friend, token`). Every miss
  is one uniform 401 + a cleared cookie; `Cache-Control: no-store`; no limiter (input = 256-bit token).
- `POST /api/friends/session/logout` deletes the cookie's session row and clears the cookie
  (idempotent 200). Friend logout used to be client-only; HttpOnly means JS cannot clear the
  cookie, so `switchUser()` now calls it fire-and-forget (offline ⇒ one more restore possible).
  A logout now really ends that device's session server-side.
- Client: `FriendPortal.vue`'s no-localStorage branch asks `restoreFriendSession()` FIRST, writes the
  answer back to `gorifi_friend_auth` and runs the stored-restore path (`beginSession({})`).
- The cookie is NOT an auth credential for any other route — requests still use the Bearer header;
  the path scope keeps it off every other request. `SameSite=Lax` keeps it off cross-site fetches.

**E2E consequence.** A „fresh visit" is no longer just `localStorage.clear()`: the cookie restores the
last session BY DESIGN. `freshVisit()` in `modern-login`/`portal-explainer` and the GA-T11 re-login in
`google-auth` now call `page.context().clearCookies()` first. Playwright gives every test a new
context, so cross-test leakage is impossible; only same-test „log out by clearing storage" needed it.
Pinned by `e2e/tests/session-cookie.spec.js` (attributes + horizons, restore = same token, logout
kills the Bearer token too, forged cookies, the browser wipe → restore, restore opens no explainer,
logout → reload shows the login card).

## Security pass 2026-10-23 — Node October 2026 releases + dependency audit

**Runtime.** Node published security releases on 2026-10-21 (10 CVEs; fixed in `v22.23.4`, `v24.22.1`,
`v26.12.1`). The server ran **`v20.20.2`** from the nodesource `node_20.x` repo — Node 20 is END-OF-LIFE
(April 2026), gets no fix and is „always affected". Dev machines and the e2e gate already run
`v22.23.4`. Reachability for this app: the Brotli decoder OOB write (High, RCE) is NOT reachable through
request bodies — Express 4's body-parser inflates only `gzip`/`deflate`; the TLS hostname-verification
bypasses and the c-ares/undici/CA-bundle updates matter for the app's OUTBOUND calls (Mailgun, Google
token verification, image-from-url); the permission-model / SEA / snapshot CVEs do not apply (none used).
⚠ Upgrading Node changes the native ABI: `better-sqlite3` must be rebuilt in BOTH `/var/www/gorifi*/backend`
(a normal backend deploy's `npm ci --omit=dev` does it) and the `gorifi` user's PM2 daemon must be
restarted on the new binary (`pm2 update`) — the binary is shared by prod AND staging on one LXC.

**Backend deps** (`npm audit fix` + `csv-parse` 5 → 7, 0 advisories left): `proxy-addr` 2.0.8 (critical
IPv4-mapped trust-SUBNET spoof — not reachable: `trust proxy` is a HOP COUNT, `2`), `qs` 6.16.1 /
`body-parser` 1.20.9 / `express` 4.22.3 (array-limit bypass + DoS), `multer` 2.5.0 (five DoS/limit
bypasses — every upload route sits behind `requireAdmin`), `nanoid` 5.1.16, `csv-parse` 7.0.3 (prototype
replacement via `columns` — admin-only CSV import; `parseCsvRecords()` options unchanged and verified).

**Frontend deps** (`npm audit fix`): `vue` 3.5.44, `vite` 7.3.7, `postcss` 8.5.31 and transitive fixes.
⚠ Left open on purpose: the `braces`/`micromatch`/`chokidar`/`postcss-selector-parser` advisories all sit
INSIDE `tailwindcss@3.4.19`'s build-time chain (no fix on v3); they process only our own source at build
time and ship nothing to the browser. Clearing them means the Tailwind 4 migration — a separate effort.

**Gate:** full suite on Node 22.23.4 with the bumped trees — 2596 passed / 63 skipped / 2 failed, both
PRE-EXISTING and unrelated to the bumps: `portal-shell.spec.js:522` (the `weeksUntil('2026-10-03')`
time-bomb) and `admin-token-retry.spec.js:290` (`ledger-packeta-fee`, `live-stats`, `session-cookie`
specs keep a private admin request helper — FUP-T27 §5 sweep, red on `main` too).

## §admin-sessions — 2026-11-12: one admin session PER DEVICE, 60 days

**Symptom (PO):** „every time I open /admin I get the login screen", despite a 7-day token.
**Cause, measured in the prod nginx log:** 22 admin logins in 12 days, alternating iPhone
Safari ↔ Mac Chrome. There was ONE `settings('admin_token')` row and `mintAdminToken()`
`INSERT OR REPLACE`d it, so each device's login logged the other one out. Google was
never the problem (GIS auto-select would not have helped on iOS Safari anyway).

**Fix:**
- `admin_sessions (token_hash PK, expires_at, created_at)` — created in `schema.js
  migrateAdminSessions()`, which also carries the legacy row's token over (hashed, its own
  expiry, no extension) and deletes the settings row, so the deploy logs nobody out.
- Only `sha256(token)` is stored (`hashLoginToken`, the magic-link idiom): a copied DB
  file opens nothing. The raw token still lives only in the browser's `localStorage`.
- `mintAdminToken()` (password + Google login): purges expired rows, INSERTs one row,
  **60-day FIXED expiry** (PO: „60 days ideally"; not sliding — a stolen token dies on
  schedule however much it is used).
- `isValidAdminToken()` (`middleware/admin-auth.js`) is the ONE reader; `POST /verify`
  now calls it too (it used to re-parse the settings row by hand — two copies).
  A non-string header (repeated `X-Admin-Token`) is refused before `createHash`.
- Logout deletes only the caller's own row; admin `change-password` deletes ALL rows.

**Test fallout (all updated):** `api-security` (stale token = its own session logged out;
the destructive test also proves the OTHER device survives), `google-auth` §UC-GA-011
(the „one token app-wide, both directions" test is now „coexist + logout ends only its
own"; the mint test reads the hashed row and the 60-day expiry), `admin-token-retry`
(`rotateFromElsewhere(token)` = that token's logout from the other context + a fresh
login — §1–§4 keep their meaning), `helpers/admin.js` header, the e2e scrub
(`DELETE FROM admin_sessions` + a verify line — ⚠ `make-test-db.sh` fails closed until
PRODUCTION has the table). Many spec COMMENTS still describe „one admin_token row,
every login rotates it" (`guest-rewards`, `guest-admin-view`, `guest-aggregation`,
`friends-consolidation`, `guest-order-recovery`, `whatsapp-*`, `bcrypt-nonstring-shape`,
`google-auth` GA-T10 headers): the adopt-the-browser's-token discipline they describe is
now harmless rather than necessary — read them as history.
