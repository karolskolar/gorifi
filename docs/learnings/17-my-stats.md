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
  own sentence, never inside ~~„Spolu za kávu"~~ the card's money (the hero's sum since
  MS-T9, §18) — the footnote says so.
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
  `lib/features.js MY_STATS_NEW_BADGE` (mirrored in `e2e/helpers/features.js`; a DATE since
  2026-11-15 — §24).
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

- ~~When to turn `MY_STATS_NEW_BADGE` (and module 22's `TOP_COFFEES_NEW_BADGE`) off.~~ —
  ANSWERED 2026-11-15: after 3 December 2026, both, by date (§24).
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
  onProfileSaved` already merges the PATCH answer, and the ~~15-key~~ payload pin stays closed (16 keys since MS-T9, §19). The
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
- ~~18 g as the default: say so if 15 g (or another dose) fits the circle better — one line.~~
  — ANSWERED 2026-11-15: „Nechaj ako je" — 18 g stays.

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

## MS-T9 / „Ušetrené oproti e-shopu" + the money in the hero (`task/eshop-saving`, 2026-11-14)

### 18. What the PO asked for, and the one thing to confirm

- **Request:** the top-left tile („Spolu za kávu") becomes „how much this friend saved against
  the e-shop"; the total money moves up beside the total weight („váha, nejaké lomítko, suma");
  the other three tiles stay. Rule as given: „všetka káva z Goriffee je v e-shope o 30 %
  drahšia, na Robovu kávu sa to nevzťahuje".
- ~~**Formula shipped:** saving = 30 % of what the friend paid for Goriffee coffee (e-shop =
  paid × 1.30). ⚠ **Open for the PO:** if the truth is „the circle pays 30 % LESS than the
  e-shop", the e-shop price is paid ÷ 0.7 and the saving ≈ 42.9 % of paid — for 223.27 EUR
  that is 95.69 EUR instead of 66.98 EUR. That is a change of `eshopSaving()`'s formula, not of
  `ESHOP_MARKUP_PCT`.~~ **→ ANSWERED 2026-11-15, the discount reading: §22.** The friend margin tiers (30/35/40 %, `helpers/analytics.js`) are a
  DIFFERENT number — never wire the two together.
- **Split:** the server publishes the BASE (`goriffee_total`), the display lib owns the
  percentage. A percentage change is then a frontend-only deploy, and the payload carries a
  fact („paid for Goriffee coffee") instead of a claim.

### 19. `goriffee_total` — what is in it

- Summed from LINES (`order_items.price × quantity`, the snapshot — never re-priced from
  today's catalogue), so the route's lines SELECT gained `oi.price`. `total` is still
  `orders.total` once per order (M7): two sources on purpose, and nothing asserts
  `goriffee_total ≤ total` — do not add that assertion, an order total that was ever not the
  sum of its lines would break it for no user-visible reason.
- **Which line is Goriffee** = the roastery the „Pražiareň" breakdown already resolves
  (catalogue row → the line's product roastery → the `'Goriffee'` default), matched by
  `isGoriffee()` — trimmed, case-insensitive, EXACT. ⚠ The breakdown itself keeps roastery
  names AS WRITTEN (a product stored as `goriffee` is its own entry there, pre-existing);
  only the money rule folds case. The first draft of the test asserted the breakdown's name
  list and reddened on exactly that — the test, not the product.
- Only WEIGHING lines count: a `unit` line is priceable but is not coffee, so it is in
  `total` and not in `goriffee_total`. A roastery-less product falls to the default, i.e.
  COUNTS as Goriffee — the same answer the breakdown gives.
- `lineMoney()` returns 0 for a non-number, a non-finite or a non-positive price/quantity —
  bad data can only under-state the saving, never inflate it.
- `eshopSaving()` works in whole cents (~~`Math.round(n × 100) × 30 / 100`, so 223.27 → 66.98~~
  → §22: `Math.round(Math.round(n × 100) × 30 / 70) / 100`, so 223.27 → 95.69)
  with no float tail; pinned with ~~four~~ six amounts in §1.
- The payload is 16 keys; `PAYLOAD_KEYS` in the spec is the closed list.

### 20. The hero: measured, not eyeballed

- First idea (a negative-margin gutter with a `::before` slash and `overflow-x: clip`) was
  dropped before building: the spec's `expectNoOverflow` reds on any element with
  `rect.left < -0.5`, which is what a pulled-back row is.
- Shipped: `.ms-hero-row` (flex, wrap, baseline) = `.ms-hero-w` (weight + the slash) +
  `.ms-hero-money`. The slash belongs to the weight group so a wrapped money line never
  starts with it.
- ⚠ **The first sizes wrapped at every phone width.** With the old hero size
  (`clamp(48px, 21vw, 88px)`) and money at `clamp(30px, 10vw, 44px)`, „25.15 kg / 940.63
  EUR" put the money UNDER the weight at 320, 360, 390 and 430 px. Shipped sizes: weight
  `clamp(40px, 14vw, 68px)`, money `clamp(22px, 7.4vw, 36px)`, 8 px gaps. Re-measured: one
  line at 320 px for the largest real friend (money's right edge 284 of 285 px — ONE pixel
  of room, so a bigger font or gap there needs a re-measure) and for typical figures at
  320/360/390; the HOSTILE mock (123.45 kg / 12 345.67 EUR) wraps after the slash with
  `scrollWidth == clientWidth`.
- The hero number is therefore SMALLER than it was on production (68 px cap instead of 88) —
  the price of two figures on one line; a PO call if the big number is missed.
- `stats-total` is the SAME testid on a different element (the tile → the hero). It now
  reads „162.40 EUR" split over two spans — pin it with a `\s*` regex, not an exact string.

### 21. Verification

- `my-stats.spec.js` (63 tests: four new §1 tests — the two guards, the Goriffee-only sum,
  the resolved roastery, `eshopSaving`; §2 `goriffee_total` on the real route; §3b the hero
  row, the caption, the tile order + copy, the footnote; the 320 px one-line pin) +
  `portal-vocabulary.spec.js`, one worker: **99 passed**; after the 320 px pin was added,
  `my-stats.spec.js` alone again: **63 passed**. Files reconciled. Full suite NOT run.
- The pre-change build was not re-run against the new tests; the §3b pins name elements
  (`stats-saving`, `.ms-hero-row`) that did not exist before, so they cannot pass on it.

## MS-T9a / the saving is a 30 % DISCOUNT off the e-shop price (`task/eshop-saving`, 2026-11-15)

### 22. The PO's answer, and what a „30 %" sentence does not tell you

- **PO 2026-11-15:** „Na podpultovke máme aplikovanú zľavu 30 % z ceny na e-shope. Takže asi
  je to tá druhá možnosť." The first wording („v e-shope o 30 % drahšia", 2026-11-14) was the
  same fact said loosely; §18 shipped it literally and flagged the other reading, which is
  the true one.
- **Formula now:** the friend paid 70 % of the e-shop price ⇒ e-shop = paid ÷ 0.7 ⇒
  saving = paid × 30 / 70 ≈ 42.86 % of paid. 223.27 EUR → **95.69 EUR** (was 66.98),
  100 → 42.86, 70 → 30. In code: `Math.round(Math.round(n * 100) * PCT / (100 - PCT)) / 100`
  — cents first, ONE division, one rounding.
- **Rename, not just a new body:** `ESHOP_MARKUP_PCT` → `ESHOP_DISCOUNT_PCT`. The old name
  described the retired reading; §1 pins that the old export is `undefined`, so a
  half-reverted lib reds instead of quietly computing 30 % of paid again.
- **The general trap:** „X % dearer" and „X % cheaper" are the same sentence only at X = 0.
  A percentage needs its BASE named before it becomes a formula — ask which price the 30 %
  is taken from. The spec now spells the base out (23 §UC-MS-007 item 5a).
- **Footnote** (PO draft): ~~„Úspora je rozdiel oproti cene v e-shope: káva Goriffee je tu o
  30 % lacnejšia – káva Robo sa do nej neráta."~~ — states the discount, the PO's own framing.
  The Robo clause was removed the same day: §23.
- **Scope:** frontend lib + the view's import/footnote + a comment in the backend helper; the
  payload (`goriffee_total`) did not move — which is what the §18 base/percentage split was for.
- **Verification:** `my-stats.spec.js` (63) + `portal-vocabulary.spec.js` (36), one worker,
  on a rebuilt gate frontend — **99 passed**, files reconciled. Full suite NOT run.
- **Shipped together:** MS-T7, MS-T7a, MS-T9 and MS-T9a were merged `--no-ff` into `main` and
  deployed to production on the PO's word of 2026-11-15 („oprav a nasaď rovno na produkciu
  a merge to všetko").

## MS-T9b / the footnote no longer mentions Robo (`task/eshop-footnote`, 2026-11-15)

### 23

- **PO, on seeing production:** „Odstráň ešte túto vetu… – káva Robo sa do nej neráta." The
  footnote's saving sentence now ends at the discount: „Úspora je rozdiel oproti cene v
  e-shope: káva Goriffee je tu o 30 % lacnejšia."
- **Copy only.** The RULE did not move: Robo (and `unit` lines) stay outside
  `goriffee_total` (`helpers/my-stats.js isGoriffee`, pinned in `my-stats.spec.js` §1), so a
  Robo-only friend still reads „0.00 EUR". The card now says so in ONE place — the tile's
  sub-line „pri káve Goriffee" — so do not delete that sub-line as redundant.
- **Touched:** the footnote in `PortalMyStats.vue` + its exact-text pin in `my-stats.spec.js`
  §3b. Nothing else on the card, no payload, no lib change.
- **Verification:** `my-stats.spec.js` alone, one worker, on a rebuilt gate frontend (result
  on the PROGRESS row). Full suite NOT run. Merged `--no-ff` and deployed straight to
  production on the PO's word („daj to rovno na produkciu").

## MS-T10 / the two „Nové" badges end by date (`task/new-badges-until`, 2026-11-15)

### 24

- **PO 2026-11-15**, asked when to retire the badges: „Po 3.12. vypni." (Same message: the
  default dose stays 18 g — „Nechaj ako je" — and `main` was pushed to `origin/main`.)
- **Why a date in the code and not a flip on the day:** a flip needs somebody to remember,
  build and deploy on 4 December. ~~„A „new" badge has no natural end, so retiring it is ONE
  flip (no date logic)"~~ was written when no end was known; now one is.
  `lib/features.js NEW_BADGES_LAST_DAY = '2026-12-03'` + `newBadgesLive(now)`; the two flags
  `TOP_COFFEES_NEW_BADGE` / `MY_STATS_NEW_BADGE` keep their names and consumers and are that
  ONE answer. Moving the end is editing the one date.
- **The comparison is two ISO DAY strings in the viewer's LOCAL calendar** (`getFullYear` /
  `getMonth` / `getDate`, zero-padded) — never `new Date('2026-12-03')`, which is UTC midnight
  and would end the badge an hour early or late depending on the reader. On through
  3 December 23:59:59, off from 4 December 00:00.
- **Read ONCE, at module load.** A tab left open across midnight keeps its badge until the
  next load — accepted; a ticking clock for a badge is not worth a timer.
- **E2E helper:** `e2e/helpers/features.js` used to regex `export const X = (true|false)`,
  which a computed flag does not match (it THROWS „not found" by design). It now reads the
  DATE as text and applies the same day comparison on the test machine's clock — a small
  mirror, pinned EQUAL to the lib's function in `portal-menu.spec.js`. The three specs that
  branch on the flags (`portal-menu`, `my-stats`, `top-coffees`) therefore follow the date by
  themselves: green before it (badge expected) and after it (no badge expected).
- ⚠ **A browser clock set weeks ahead logs the fixture OUT:** `signIn()` stores
  `expiresAt = real now + 24 h` and `FriendPortal.vue` drops a stored login past it, so the
  date test seeds its own `gorifi_friend_auth` WITHOUT `expiresAt`. `page.clock.setFixedTime()`
  before `goto` is enough — it fixes `Date` and leaves timers running — and the test asserts
  the page really runs on the set day before it reads a badge.
- **Tests (2, `portal-menu.spec.js`):** the rule on six instants (incl. a January of the next
  year — a string compare of unpadded parts would call it earlier) + helper == app; and one
  build shown at 3 Dec 23:30 (both badges) and 4 Dec 00:30 (neither), only the clock moved.
- **Verification:** `portal-menu` (31) + `top-coffees` (46) + `my-stats` (63), one worker, on a
  rebuilt gate frontend — **140 passed**, files reconciled. Full suite NOT run.
- **After 3 December:** the flags, the helper mirror and the `if (…NEW_BADGE)` branches in
  three specs are dead weight — delete them in one sweep when convenient; nothing breaks if
  nobody does.
