# 17 — „Moja káva v číslach" (module 23, a friend's own statistics)

Per-task lessons for module 23 (`docs/specification/23-my-stats.md`). Read this before
touching `helpers/my-stats.js`, `helpers/top-coffees-data.js`, `routes/my-stats.js`,
`PortalMyStats.vue`, `lib/my-stats.js`, or the „Moje objednávky" view of
`FriendPortalSession.vue`.

---

## MS-T1..T5 / the whole module in one branch (`task/my-stats`, 2026-11-14)

### 1. Shape

- PO asked for personal statistics beside „Top 5 káv", chose the prototype's „ukážka A"
  (basic numbers), „Ochutnané N z 5" and „Káva v čase", parked the comparison with others,
  and did NOT want new menu rows. Result: three tabs INSIDE „Moje objednávky"
  (Objednávky / Moje kávy / V čase), no sixth friend route, no new drawer row.
- Backend: `helpers/my-stats.js computeMyStats()` (PURE) + `routes/my-stats.js`
  (`GET /api/my-stats/:friendId`, `requireFriendOwner`). Frontend: `lib/my-stats.js`
  (display arithmetic, dependency-free), `PortalMyStats.vue` (the whole view), the session
  owns which tab is open. ~~No schema change, no write.~~ (One column since MS-T7, §12.)

### 2. The tab lives in the query, the view in the session

- `/moje-objednavky?tab=kavy|v-case`; the first tab has NO parameter, so every address a
  friend already knows keeps meaning what it meant, and the drawer link lands on tab 1.
- `router.replace`, never `push`: three tabs must not become three Back presses.
- `PortalMyStats.vue` takes `tab` as a prop and emits `select`; the session's `statsTab`
  is a `computed` off `route.query.tab` (`tabFromQuery`, an unknown value ⇒ tab 1). That
  keeps module 18's rule („every piece of portal state lives in the session") without the
  component touching the router.
- The history list was NOT moved into the component: it stays the session's markup and
  state and is passed through the default SLOT. `portal-history.spec.js` kept passing
  untouched apart from the drawer sub-line pin (§5 below) — moving 150 lines of working
  list into a new file would have bought nothing and risked every pin on it.
- The statistics request is the VIEW's (one `loadSeq`-guarded fetch per mount), never the
  landing's: `payment-links.spec.js`'s „one balance request per landing" and the landing's
  request budget are untouched, and switching tabs fetches nothing.
- The history NEVER waits for the statistics: tab 1 renders the list at once and the card
  appears when (and only if) the read answers with at least one counted order. A failed
  read adds a slim banner + retry above the list; it does not replace it.

### 3. One loader for two routes — `helpers/top-coffees-data.js`

- „Ochutnané N z M" needs exactly the Top N the friend sees on `/top-kav`. A second copy
  of the four SELECTs in the new route would have been a second home of module 22's input
  set, so they moved out of `routes/top-coffees.js` into `loadTopCoffeeInputs()` and both
  routes call it. `top-coffees.spec.js` ran green unchanged (46 tests) — the proof that
  the extraction changed nothing.
- The loader gained ADDITIVE columns for module 23 (`name`/`created_at` on the rounds,
  `roastery` on the catalogue); `rankTopCoffees()` reads neither.
- `coffeeEntry()` is now EXPORTED from `helpers/top-coffees.js`: the friend's own coffee
  list must merge Brazil Caramelo's roasts exactly like the ranking does (D7), or „tasted"
  could never match a merged entry. Same function, not a re-statement.
- The rule stays: both files only SELECT. Which rounds/orders count is the pure helper's.

### 4. What counts (the decisions that are easy to get wrong)

- A counted order = `submitted`, in a counted round (module 22's D1) that is not the
  `_placeholder` stand-in. An order in an OPEN round is invisible until that round is
  uzavretá — §2 of the spec pins it live (submit ⇒ byte-identical answer; lock ⇒ moves).
- **Ordered** needs at least one line with a real quantity. A `unit` line (priceable,
  weightless) makes the round ordered and adds money, 0 g.
- Weight is PHYSICAL (`analytics.js variantToKg`), capsules and brew bags included — not
  the tier `volumeKg()`, which zeroes them. A friend who buys capsules bought coffee.
- Money is `orders.total` once per order (goods only); the Packeta fee is reported in its
  own sentence, never inside „Spolu za kávu" — the footnote says so.
- `rounds_count` starts at the friend's FIRST ordered round. Without that, a friend who
  joined in June reads „3 z 8" and looks like they skipped five orders they could not
  have made.
- Guests are never read. Per-friend aggregates never include them (CLAUDE.md).
- Packs: `grams ÷ 250`, „≈" when it does not divide (PO: 150 g / 200 g / 1 kg packs exist,
  so a raw pack count is meaningless). Cups: ~~18 g~~ the friend's own dose (18 g until chosen — §12), rounded to tens.

### 5. Own figures vs module 22's D11

- D11 („no kg / packs / money on the friend surface") is about the CIRCLE. A friend's own
  kg and EUR are theirs to see, and module 23 shows them. The `circle` block keeps D11:
  `rank, tied, name, note, share, tasted` — a closed key set, pinned in §2.
- PO parked the comparison with others (M6): nothing in the payload ranks people.

### 6. The drawer row — 18 §UC-PI-004 item 2 is superseded

- ~~„{n} objednávky · naposledy {cycleName}" / „Zatiaľ žiadne"~~ → the fixed
  „História, moje kávy, káva v čase" + a „Nové" `acc` badge behind
  `lib/features.js MY_STATS_NEW_BADGE` (mirrored in `e2e/helpers/features.js`).
- Why fixed: the row now opens three things, and a sub-line that describes one of them
  (the count) under-sells the other two. The count moved INTO the view („Objednávky N z M").
- Consequences, all handled: the drawer no longer prints a round name (its `subData`
  seam stays in `NeoDrawer.vue`, unused by this row); `ordersAccusativeLabel` lost this
  caller but `GuestShareDialog.vue` still uses it — do not delete it.
- Pins moved, each marked `SANCTIONED EDIT, module 23` in place: `portal-menu` (item 2's
  three fixtures now prove NONE of them changes the row; `.badge` counts), `portal-history`
  (the „drawer and list count the same rounds" test became „the list counts; the drawer
  says a fixed line and no round name"), `portal-fidelity` (the 320 px drawer probe's
  hostile text is the friend's name only), `portal-vocabulary` (the new view joins the
  sweep), `api-security` (`FRIEND_IDENTITY_ENDPOINTS`), `e2e/helpers/portal.js`.

### 7. Two real 320 px defects, both found by a HOSTILE payload

The seeded data fit. A mocked payload with a three-digit weight and a long type label
did not:

- **The hero number**: „123.45 kg" at 88 px is 303 px wide in a 288 px card. Fixed with
  `font-size: clamp(48px, 21vw, 88px)` + `flex-wrap` on the row (the unit may drop below).
- **The type chip**: a `white-space: nowrap` chip with a 40-character purpose pushed the
  document to 354 px. Fixed with `white-space: normal; overflow-wrap: anywhere; min-width: 0`
  on that chip only.
- Lesson: a „fits at 320 px" test on realistic data proves the data is short. Every text
  the server sends (catalogue names, purposes, round names) and every number without an
  upper bound needs a hostile case.
- **The guard must name the offender.** The first red said only „document 354 > 320".
  `expectNoOverflow` now makes ONE assertion over `{ document, body, ancestors, elements }`
  — the diff of a red run lists the spilling elements with their left/right edges. Two
  `expect`s in a row stop at the first and hide the useful one.

### 8. The chart

- One bar per counted round, per YEAR (a year switch only when the series spans more than
  one; the newest opens). The year is read from the round's NAME first („Goriffee Jún
  2026"), then its date — a round named for January but opened on 28 December belongs to
  the year it is named for.
- Bar labels are the month read from the name (Slovak stems, so „augusta" matches), else
  the short date. Bars are buttons with an `aria-label`; the detail line under the chart
  is the tooltip's job done for touch. More than nine bars ⇒ the `dense` class.
- A skipped round is a stub, not a hole: the gap is the information.
- Single series, so no legend and no palette question — a bar wears the theme's soft
  accent and the selected one the full accent (plus `aria-pressed`, never colour alone).

### 9. Copy

All strings are PO-DRAFT (the PO approved the prototype's copy, the implementation
re-uses it): vy-form, impersonal, „objednávka" never „kolo", „uzavreté". The tile
„ani jedna vynechaná" appears only when N = M.

### 10. Verification

- `my-stats.spec.js` 49 tests: §1 pure homes with plain `node`, §2 the route, §3 the view.
- Targeted batch, one worker, 14 files (`my-stats, top-coffees, api-security, portal-menu,
  portal-history, portal-vocabulary, portal-fidelity, portal-shell, portal-appbar,
  portal-landing, portal-session-boundary, self-hosted-fonts, portal-balance,
  portal-explainer`): **475 passed, 3 skipped** (the three GL-T6c standing-link tests,
  PARKED), files that ran reconciled against the list. The full suite was NOT run.

### 11. Open for the PO

- When to turn `MY_STATS_NEW_BADGE` (and module 22's `TOP_COFFEES_NEW_BADGE`) off.
- The comparison with others (M6) — parked, nothing built.
- The copy above is a draft until confirmed on staging.

## MS-T7 / the friend's own dose per cup (`task/cup-grams`, 2026-11-14)

### 12. Why, and what was decided

A member read „≈ 350 šálok … pri 18 g kávy na šálku" and answered „niektoré som robil z 15 g,
takže som asi bližšie k 400". PO: make it an optional profile setting, pick a default. Decided
(23 M9, §UC-MS-006):

- **Default stays 18 g** — the shipped figure, so no friend's number moved on deploy. It has ONE
  home, `frontend/src/lib/my-stats.js DEFAULT_CUP_GRAMS`; the server stores no default.
- **`friends.cup_grams INTEGER`, NULL = never chosen.** No DEFAULT and no back-fill on purpose: a
  stored 18 would freeze every friend at today's default, and a later default change could not
  reach them.
- **5–30 g, whole numbers.** A float or a numeric string is a 400, not a rounding: the stepper
  only ever sends an integer, so anything else is not this UI.

### 13. Where each half lives

- Bounds + `parseCupGrams(body)` → `backend/src/helpers/my-stats.js` (pure, so §1 imports it with
  plain `node`); mirrored as `MIN_CUP_GRAMS`/`MAX_CUP_GRAMS` in the display lib and pinned EQUAL.
  `parseCupGrams` returns `{value: undefined}` for an absent key — including a non-object body and
  an INHERITED key — `{value: null}`, `{value: n}`, or a fresh `{error, field}`.
- ONE writer: `PATCH /friends/:id/profile`. The check sits before every write of the request, so
  `{name, cup_grams: 4}` changes neither column (pinned by reading the row back). The admin PATCH
  ignores the key (pinned). §1 walks `backend/src` in SOURCE: the only file that writes the column
  is `routes/friends.js`, and `routes/my-stats.js` never mentions it.
- The value reaches the card as a PROP (`:cup-grams="props.friend?.cup_grams ?? undefined"`), not
  through the stats payload: the friend object is already hydrated, `FriendPortal.vue
  onProfileSaved` already merges the PATCH answer, and the 15-key payload pin stays closed. The
  e2e counts stats requests around a save: exactly one.

### 14. Traps

- **The delta rule is what keeps NULL.** The modal seeds the stepper with `cupGramsOf(stored)`,
  i.e. 18 for a friend who never chose. Sending the field on every save would write 18 into the
  row the first time such a friend fixes a phone number. The payload carries `cup_grams` only when
  it differs from the open-time value (same shape as the WhatsApp checkbox, 21 §UC-WA-003).
  Consequence, accepted: a friend on NULL cannot store an explicit 18 — it would read the same.
- `NeoStepper` has no `max` prop: the ceiling is `:inc-disabled="value >= MAX_CUP_GRAMS"`, which
  the component guards in JS too (a dispatched click on the disabled „+" is pinned as a no-op).
- The stepper is not an `<input>`, so `portal-profile-modal.spec.js`'s input-id ORDER pin did not
  move; its `.field-help` count did (6 → 7, a sanctioned edit with the new string pinned).
- „Zmeniť gramáž" opens the profile modal on a CLICK, so it is not a self-raising overlay: 18
  §UC-PI-015's ten mounts / eight terms are untouched.
- A text button in a card is ~18 px tall by itself. It is `inline-flex; min-height: 36px` with a
  negative bottom margin so the card does not grow; the 320 px test pins height ≥ 32.

### 15. Verification

- `my-stats.spec.js` 58 tests (was 49): §1 +5 (default, own dose, bounds EQUAL, parser shapes, the
  source one-writer walk), §2 +1 (the route end to end), §3e +4 (card → profile → save → recount;
  floor/ceiling; untouched field keeps NULL; 320 px).
- Targeted batch, one worker, 11 files (`portal-profile-modal, whatsapp-schema,
  google-auth-schema, guest-standing-link, portal-vocabulary, portal-fidelity, api-security,
  nonstring-body-shape, friends-consolidation, portal-appbar, portal-history`): **681 passed,
  33 skipped** (22 standing-link + 11 profile auto-open, both PARKED), files that ran reconciled
  against the list. The full suite was NOT run.

### 16. Open for the PO

- The copy („Káva na jednu šálku", the help line, „Zmeniť gramáž") is a draft until confirmed.
- 18 g as the default: say so if 15 g (or another dose) fits the circle better — one line.

## MS-T7a / a dose-only save needs no phone (`task/cup-grams`, 2026-11-14)

### 17. The bug the PO found on staging, and why no test saw it

- **Report:** „Ak mením počet gramov, tak sa mi neaktivuje tlačidlo uložiť." The stepper worked,
  „Uložiť" stayed disabled, the setting could not be stored.
- **Cause:** not the new row. „Mobil *" is REQUIRED since PI-T10 (18 §UC-PI-015 row 3) and the
  button was `!name || !phone || saving`. A friend with no phone on file therefore cannot save
  ANYTHING in the modal until they type one — acceptable for contact edits, fatal for an
  optional setting. **Measured:** staging 31 of 32 active friends have no phone, PRODUCTION
  **44 of 87**. Half the circle would have met a dead button.
- **Why MS-T7's 58 tests were green:** every fixture friend is created WITH a phone
  (`ensureUiFriend()` → `'0900 000 232'`) — and that is the house rule (CLAUDE.md, the PI-T10
  fixture fact), because a phone-less fixture cannot save the form. The rule that keeps
  fixtures saveable is exactly what hid the population that cannot save. ⚠ A new field in the
  profile modal needs ONE test with a phone-less friend, or it is tested only for the half of
  the circle that never has the problem.
- **Fix (the narrow one):** `profileDoseOnly` = the dose differs from the open-time value AND
  name / Mobil / E-mail / Packeta / the WhatsApp box all equal theirs; `profileCanSave` =
  `name && (phone || profileDoseOnly)`. The button's `disabled` and `saveProfile()`'s guard
  read that ONE computed. The payload is then `{ name, cup_grams }` — the phone key is absent,
  and the route's `phone !== undefined && !phone` 400 fires only on a PRESENT key, so the
  backend is untouched. Rejected: dropping the required phone (the PO's PI-T10 rule, and the
  WhatsApp module wants the number) and „type a phone first" (leaves the feature dead for 44
  people who were asked for nothing).
- ⚠ **The exception is deliberately not „any optional field"**: Packeta or the WhatsApp box
  changed beside the dose ⇒ Mobil is required again. Widening it is a PO call (it would be the
  end of §UC-PI-015 row 3 in practice), not a refactor.
- **Test:** `my-stats.spec.js` §3e „a friend with NO phone on file can save the dose" — the
  ADMIN PATCH clears the phone (the only route that may), restored in `finally`; asserts
  disabled at open (non-vacuity), enabled after one stepper click, disabled again with a
  Packeta or a name edit beside it and when the dose returns to its open-time value, the wire
  body `[{ name, cup_grams: 17 }]`, the recount, and that the row still has no phone. ⚠ The
  fixture friend is SHARED by the describe and an earlier test leaves a Packeta address on it:
  „back to what it was" must be the field's open-time `inputValue()`, never a typed `''` (the
  first draft reddened on exactly that — the test, not the product).
- **Verification:** `my-stats`, `portal-profile-modal`, `whatsapp-schema`, one worker: **124
  passed, 11 skipped** (the PARKED auto-open tests), files reconciled. The pre-fix code was not
  re-built to watch the new test go red; by construction its first `toBeEnabled()` cannot pass
  on `!phone ⇒ disabled`. Full suite NOT run.
