# 16 — „Top 5 káv" (module 22, the circle's favourite coffees per type)

Per-task lessons for `docs/specification/22-top-coffees.md`. Read this before touching
`backend/src/helpers/top-coffees.js`, `backend/src/routes/top-coffees.js`,
`frontend/src/components/PortalTopCoffees.vue`, the `/top-kav` route or the drawer's
„Top 5 káv" row.

> **Module 23 (2026-11-14):** the route's four input SELECTs moved to
> `backend/src/helpers/top-coffees-data.js loadTopCoffeeInputs()` — `routes/top-coffees.js`
> and `routes/my-stats.js` both call it — and `coffeeEntry()` is exported for the friend's
> own coffee list. Where a section below says the ROUTE selects, read „the loader". The
> rules did not move: they are still the pure helper's. See learnings 17 §3.

---

## TC-T1 / TC-T2 / TC-T3 / TC-T5 — the metric, the route, the view (2026-11-14)

### 1. Shape

- **ONE home of the metric: `backend/src/helpers/top-coffees.js`, PURE** (imports only
  `helpers/analytics.js`, which itself imports nothing). `rankTopCoffees({ cycles, catalog,
  offered, sales })` returns the whole response. Exported rule functions, each pinned by
  `e2e/tests/top-coffees.spec.js` §1: `isCountedCycle` (D1), `isCountedSale`, `saleAmount`
  (D3), `normaliseCoffeeName` + `isCarameloRoast` (D7), `typeKeyOfPurpose`, `MIN_OFFERED` (D4),
  `TOP_COFFEE_TYPES` (order + D5 tops).
- **The route only SELECTs — and it selects UNFILTERED rows.** `GET /api/top-coffees` reads every
  `order_cycles` row (`id, type, status`), the whole catalogue, every `products` row with a
  source id, every friend line WITH `orders.status` and ~~every guest line WITH
  `guest_orders.status`~~ (→ review round, §7: the guest half now comes from
  `guestCycleItems()`). The helper does all the filtering. ⚠ This deviates from the spec's
  „offered = … over the counted cycles" phrasing in WHERE the filter runs, not in what it
  computes: a `WHERE status IN ('locked','completed')` in the route would be a second copy of
  D1 that §1 cannot see, and the D1/sale-status mutations would then survive the pure tests.
  Volumes are tiny (≈ 700 friend lines + ≈ 60 guest lines all-time on the template), so
  no caching (spec: out of scope).
- **Five SELECTs, not „four"** (spec §Homes): friend and guest lines are two queries merged in
  JS, never a second `LEFT JOIN` (CLAUDE.md guest-aggregate rule). ~~The guest query was
  inlined~~ → review round §7: it is `helpers/guest-aggregation.js guestCycleItems()`.
- Mount: `app.use('/api/top-coffees', topCoffeesRouter)` — BARE, beside `/api/images`; the
  handler calls `validateFriendAuth` and passes its `{error,status}` through. An admin token
  alone ⇒ 401 (pinned in §2 with a non-vacuity check that the same token opens an admin
  route). `Cache-Control: no-store`. Not in `ADMIN_ENDPOINTS`, by design.
- `saleAmount()` REUSES `variantToKg()` because it is the PHYSICAL table the spec lists
  (`volumeKg()` is not — it zeroes capsules/brew bags). ⚠ `variantToKg` indexes an object
  literal, so `'constructor'`/`'__proto__'` resolve to inherited members and the product is
  NaN; the helper maps every non-finite result (and a non-string variant, and a non-number /
  non-positive quantity) to 0. Capsules weigh `quantity` (packs) regardless of variant (the
  reference script did the same).
- D7 normalisation: NFD + strip combining marks, lowercase, every non-`[a-z0-9]` run → one
  space. „Brazil, Caramelo - Natural" (the TEMPLATE's spelling — with the comma) ⇒ „brazil
  caramelo natural". Merge iff the normalised name is „brazil caramelo" or starts with
  „brazil caramelo " (a WORD boundary — „Brazil Carameloso" stays its own), the type is not
  capsules, and ~~no word is „decaf"~~ → review round §7: no word STARTS „decaf" and the name
  does not contain „bez kofe…" (`/\bdecaf|\bbez kofe/` on the normalised name). One entry PER TYPE (`caramelo:<typeKey>`), so a Filter
  roast would merge into a Filter „Brazil Caramelo". `offered_count` of the merged entry = the
  UNION of its roasts' rounds — which is why two roasts each offered once become eligible
  together (pinned).
- ⚠ ~~`tied` over the whole eligible list~~ → ~~SUPERSEDED, review round §7 (spec D9): `tied` is
  decided AFTER the cut, among SHOWN entries only.~~ → BACK to the whole list (PO 2026-11-14
  redesign, §10 below): the helper no longer cuts, so there is no „shown" to scope it to.
- D9: ties are decided on the ROUNDED share; the sort is by EXACT share, so equal rounded
  values are contiguous and `rank = prev.rank` when equal, else `index + 1` (competition:
  1, 2, 3, 3, 5). ~~`tied` is computed over the WHOLE eligible list, so the 5th entry says
  „Delené 5. miesto" when it ties the 6th that was cut~~ — SUPERSEDED (orchestrator, spec D9
  2026-11-14): only among SHOWN entries; a lone „Delené" with no visible partner reads as a
  bug. The list never overflows (exactly `top` entries, spec §Data rules). ⚠ BOTH halves of
  this bullet are history since §10: `tied` is over the whole list again (the label renders
  only in the expanded view, which shows every partner) and the helper returns every
  eligible entry — the `top` cut is the compact view's slice.
- Cut order: exact share desc → more offered rounds → `localeCompare(…, 'sk')`. The sk
  collation is load-bearing and pinned: „Cyprus" < „Čad" in sk (č after every c), the
  opposite of the root locale.
- Top-level `orders_count` = the number of counted rounds (all four types together);
  per-type `orders_count` = rounds in which the TYPE was offered at all (D10).
- A coffee whose offered rounds sold nothing of its type reads `share: 0` (never NaN) and
  stays eligible — the spec's eligibility is offered-count only.

### 2. The view

- `/top-kav` (`friend-top`, `meta.view: 'top'`), the SAME `FriendPortal.vue`, no guard — the
  fifth portal route. Appbar subtitle „Top 5 káv"; the hamburger stays (only the explainer
  swaps it for the back chevron, `appbar.menu`).
- Drawer row after „Zostatok a platby": icon `trophy` (new in `icons.js`, the `Menu.dc.html`
  paths), sub „Najobľúbenejšie kávy podľa typu", badge `{ text: 'Nové', tone: 'acc' }` while
  `lib/features.js TOP_COFFEES_NEW_BADGE` (mirrored in `e2e/helpers/features.js`; since
  2026-11-15 the flag is a DATE — on through `NEW_BADGES_LAST_DAY`, learnings 17 §24). ⚠ `acc` is
  the theme's existing `.badge.acc` (accent fill, −1.5° tilt — the prototype's look); NO theme
  edit and no drawer markup edit were needed — `NeoDrawer` already binds `badge.tone` as a
  class. Only its shape comment grew `'acc'`. A badge row has no chevron (the drawer's
  `v-else`), matching the prototype.
- `PortalTopCoffees.vue` is the whole view (the `PortalExplainer` shape): `v-if`-mounted ⇒
  every entry re-reads; `loadSeq` guards retry/unmount; selected type + ~~expanded rows~~ the
  ONE `showAll` flag are local. ~~Phone/desktop is a `matchMedia('(min-width: 768px)')` ref,
  not CSS only: on a phone the row is a `<button aria-expanded aria-controls>`, on a desktop
  the detail is always shown and there is no button (a disclosure control would announce a
  state that does not exist).~~ — SUPERSEDED by §10 (PO 2026-11-14): both viewports open
  compact, one `top-expand` button under the list, no `matchMedia` left in the component.
  Tabs are `role="tablist"`/`tab` buttons with `aria-selected`, roving `tabindex`
  and Arrow/Home/End — the theme's `.tab`/`.tab.on`, but NOT `.cat-tabs` (sticky +
  `z-index:40`). Coffee names render inside `data-user-copy` spans (catalogue free text).
- Copy of the „Ako sa to počíta" card is `Main.dc.html` ~~verbatim~~ — except the EXAMPLE,
  re-worded by the PO on 2026-11-14 (first staging look: „10 kg" read as one order's volume;
  it now names 3 orders and adds „Sčítavajú sa vždy všetky objednávky… – najmenej dve."),
  and the same day's `top-meaning` sentence ~~above a non-empty list~~ (22 §UC-TC-002 item
  2a — it is the card's LEAD paragraph since TC-T7, §12).
  The prototype artifact was NOT updated to match — the spec is the reference. The step glyphs reuse
  `.p2-step` (theme) + `NeoIcon` `list`, the NEW `percent`, and `check` at 22 px (⚠ `check`
  keeps its 3.6 stroke — the prototype's step-3 tick is 2.6; a second tick glyph was not
  worth a near-duplicate icon).
- `lib/plural.js` grew `ordersLabel` (nominative: 1 objednávka / 2–4 objednávky / 5+
  objednávok) ~~and `ordersGenitiveLabel` („z 1 objednávky" / „z N objednávok")~~ (the
  genitive form was DELETED by TC-T7 with the full sentence that used it, §12). NOT
  `ordersAccusativeLabel` — the 1-branch differs („1 objednávku").

### 3. Decisions / deviations to know

- **„Ako sa to počíta?" link placement**: under the H1, above the tabs, as both prototypes —
  ~~the spec said „under the list"~~ → the spec now says „under the page heading" (§UC-TC-003,
  updated in the review round), so this is the spec's placement, not a deviation.
  `href="#vypocet"` + a JS `scrollIntoView` (a bare hash would push a history entry through
  the router).
- **Desktop intro sentence** („Čo sa v Podpultovke pije najradšej. Poradie určuje podiel na
  predaji, nie počet kíl.") exists only in `Desktop.dc.html` and in no spec line — NOT
  rendered. ⚠ PO question if wanted.
- Empty states: no tab at all ⇒ the „Rebríček sa zobrazí…" sentence alone; a selected type
  with no eligible coffee ⇒ the „Top N · {N} objednávok" line + that sentence.
- Error: `.banner.danger` „Rebríček sa nepodarilo načítať." + „Skúsiť znova".

### 4. Gate DB output (scrubbed production template, 2026-11-14)

⚠ **Kapsule #3 is CORRECTED by the review round's offered rule (§7): Brazil San Rafael 12,9 %
(6/8), not 11,1 % (7/8) as below** — one of its rows was an inactive, unsold snapshot.

`orders_count: 8`. Espresso (N 8): 1 Brazil Caramelo 22,4 % (8/8, „Všetky praženia spolu"),
2 Highlander espresso blend 18,3 % (8/8), 3 Colombia, Popayan Reserve - Washed 15,0 % (8/8),
4 Peru La Cima Washed 13,3 % (4/8), 5 Milkyway espresso blend 12,9 % (8/8). Filter (N 8):
1 Peach Please filter blend 29,5 % (7/8), 2 Kenya Kagumo AA Washed 24,0 % (2/8), 3 Rwanda
Mushonyi Washed 20,0 % (2/8), 4= Brazil Rodomunho Natural / Burundi Gakenke Washed 18,8 %
(2/8, tied). Filter Special (N 5, only FOUR eligible): 1 Colombia La Moneda Geisha 40,0 %,
2 Colombia El Capitolio Strawberry Cocktail 35,0 %, 3= Colombia La Sirena / Colombia Sinaloa
Watermelon 25,0 % (all 2/5). Kapsule (N 8): 1 Brazil Caramelo - Kávové kapsule 43,2 % (8/8),
2 Milkyway espresso blend - Kávové kapsule 37,8 % (8/8), 3 Brazil San Rafael - Kávové kapsule
11,1 % (7/8). (The template predates the prototype's ten-order extract, so the numbers differ
from its sample data — as they must.)

### 5. Traps hit

- **A stale gate server from another session held :3997** (started two days earlier on another
  scratchpad's DB). Killed by the PID owning the port, per the recipe — always check
  `ss -lptnH 'sport = :3997'` first.
- **Playwright loads every spec file at collection time**: editing a spec while a run is in
  flight does NOT change that run. Measure first, edit, then re-run.
- **One mutation survived the first draft of §1** — „no offered-count tie-break": the
  cut-order fixture's fewer-rounds coffee happened to sort last by NAME too („Šiesta"), so
  deleting the offered key changed nothing. Renamed to „Albánska" (sorts first by name) so
  only the offered key can push it below the cut. 19 mutations of the helper, all red after
  that (averaged share, all-rounds denominator, capsules by kg, MIN_OFFERED 1, no punctuation
  normalisation, decaf merges, capsule merges, exact-share ties, dense ranking, root-locale
  names, no offered tie-break, type N = all rounds, cancelled guest counts, draft friend
  counts, open rounds count, NULL type not coffee, backward-only tie flag, overflow on a
  boundary tie, no own-property guard).
- **§2's D1 proof is live and self-cleaning**: a test catalogue coffee, an OPEN round with a
  submitted 5 × 1 kg order ⇒ `toEqual(baseline)`; lock ⇒ `orders_count + 1` (and the coffee
  NOT ranked — one round); a second round, locked ⇒ the coffee is rank 1 at 100 %; deleting
  both rounds (FK cascade) ⇒ `toEqual(baseline)` again, which also proves nothing is stored.

### 6. Pins moved (TC-T3) — and what is left for TC-T4

Moved here as table updates (no pin weakened): `portal-shell` route tables (four → five,
`/top-kav → top`, router-source entry list); `portal-appbar` subtitle table (+ „Top 5 káv");
`self-hosted-fonts` route sweep + allowance (+ `/top-kav`); `portal-menu` row list (+ „Top 5
káv" after the balance row), navigation + `.on` tables (+ the new row), and the four
`drawer(page).locator('.badge')` pins SCOPED to `[data-menu-item="balance"] .badge` (count
stays exactly 1); `portal-landing` drawer row counts +1 (6→7, 7→8, 7/6→8/7, 6→7); `portal-menu` §item-4 locked
row count (7/6 → 8/7); `portal-session-boundary` — its walk checks its OWN coverage against the
drawer (`WALKED_ROWS`) and red-flagged the new row („a drawer row this walk does not visit"),
exactly as designed: `'top'` joined `WALKED_ROWS` and a „3b" stop visits `/top-kav` and
records the settled view. The first measurement (before any pin edit) was 10 failed / 415
passed / 14 skipped over 13 files: portal-landing ×3, portal-menu ×4, portal-session-boundary
×2, portal-shell ×1 (router source list). `portal-appbar` and `self-hosted-fonts` stayed GREEN
before their edit — their tables simply did not know the route, which is why they were
extended rather than left (a sweep that never opens `/top-kav` proves nothing about it).
~~Left for TC-T4~~ (done by TC-T4 — `top-coffees.spec.js` §3 + an `api-security` row): the new UI e2e itself (drawer → view, tabs, ~~phone expand, desktop always-open~~ [rewritten for the compact/expanded view, §10],
320 px, the vocabulary DOM sweep on `/top-kav`), an `api-security` friend-only pin (the 401s
are pinned in `top-coffees.spec.js` §2 already), and a „Nové"-badge pin on the new row.

## Review round (2026-11-14) — five fixes

### 7. What changed, and why

1. **OFFERED = what a friend could actually order** (spec §Data rules, MAJOR). Before, every
   `products` row counted as an offer — but the admin's catalogue untick (`PUT
   /cycles/:id/catalog-products`) and the product DELETE only set `products.active = 0`, and
   friends only ever see `active = 1` rows. So a coffee ticked by mistake and unticked again
   counted as an order it was never sold in: one more `offered_count`, and that round's type
   total added to its denominator. New rule, in the HELPER (`isActiveOffer`, `provesOffer`): a
   (catalogue coffee, counted round) pair is offered when it has an ACTIVE row, OR a COUNTED
   sale line with a real quantity (a coffee removed after somebody ordered it was on offer).
   `active` is read strictly (1/true) — an absent flag fails closed. D10's per-type N reads
   the SAME offered set, so a round whose only rows of a type are inactive and unsold does not
   count toward that type's N. The route only adds `active` to its SELECT. Measured: gate
   template Kapsule #3 Brazil San Rafael 11,1 %·7/8 → 12,9 %·6/8 (the only change, every other
   type byte-identical); production (orchestrator, read-only) 12,8 %·9/10 → 14,3 %·8/10.
2. ~~**`tied` only among SHOWN entries** (spec D9 updated) — computed after the cut; ranks
   unchanged.~~ — reverted by §10 the same day (no cut in the helper ⇒ whole list).
3. **Decaf** — `isCarameloRoast` returned true for „Brazil Caramelo Decaffeinated" and „…bez
   kofeínu". Now `/\bdecaf|\bbez kofe/` on the normalised name.
4. **Guest half from its one home** — `helpers/guest-aggregation.js guestCycleItems()` gained
   `p.source_coffee_product_id AS coffee_id` (ADDITIVE: every other caller — cycles list
   roastery breakdown, `/summary`, `/analytics/coffee`, live dashboard, rewards,
   `catalog-stats` — reads named fields; none spreads the row). The route calls it with the
   COUNTED round ids from the helper's own `isCountedCycle` (no second D1) and maps rows to
   `{ coffee_id, cycle_id, variant, quantity, kind: 'guest' }` — NO status: the helper already
   dropped cancelled sub-orders, and `isCountedSale` reads a status-less guest row as
   submitted ON PURPOSE (documented at the predicate). The cancelled branch stays as defence
   in depth and is still what §1's cancelled-guest test pins (mutation „cancelled guest
   counts" reds). The gate output was identical for every type but the Kapsule fix above.
5. **Stale „four routes/views" claims** rewritten with ~~strike~~ in `FriendPortalSession.vue`
   (the `view` doc comment, the page-column marker note), `portal-shell.spec.js` (header,
   section header, two comments, a test title, the „fifth portal view" note),
   `portal-menu.spec.js` (title „eight rows", `SEVEN` → `EIGHT`, a comment), `e2e/README.md`,
   `e2e/helpers/portal.js`, 18 §7 + §UC-PI-001 business rules, and
   `portal-subscription-invite.spec.js`'s title („four module-18 views" — its sweep still walks
   four paths; adding `/top-kav` would be an assertion change, left to an e2e row).

### 8. Mutations (round 2)

28 mutations of the helper, all red: the 19 of round 1 (re-applied to the new code) plus
inactive rows count as offers · an absent `active` counts · a sale does not prove an offer ·
a cancelled/draft sale proves an offer · a zero-quantity line proves an offer · type N from
ALL rows · `tied` over the whole list · `tied` backward only · decaf = the exact word only ·
no „bez kofe". Two survived a first pass and were closed: „any sale proves" was an
EQUIVALENT mutation (the sales loop already `continue`s on uncounted lines, so the predicate's
own `isCountedSale` was redundant — removed, and the mutation moved to the loop's order); and
„a zero-quantity line proves" had no test (Delta in the second OFFERED test now pins it).

### 9. ⚠ ~~The review-round gate met 35 PRE-EXISTING failures — proven not this module's~~ — WRONG: a gate-setup artifact (orchestrator re-run 2026-11-14)

~~`catalog-admin.spec.js` (34) and `guest-rewards.spec.js` (1, „volume survives a
root_friend_id that resolves to nothing") were run as consumers of `guestCycleItems()`.
They red identically in THREE configurations, each on a fresh template copy + seed with
`DB_PATH`: this tree; this tree with `guest-aggregation.js` reverted to HEAD; and a pure
`git archive HEAD` backend (no module-22 code at all) — the failing test lists `diff` equal.
Every one of them seeds through `node:sqlite` on `DB_PATH` (e.g. catalog-admin's pending
fixture: „exactly TWO pending rows … Received length: 0"; cycles_count 0 where 2 expected).
Not investigated further (out of this module's scope) — a FUP candidate for the
orchestrator. The other nine files of that run were fully green.~~

**SUPERSEDED the same day.** The 35 were not pre-existing and not a regression: the
Playwright process's `DB_PATH` pointed at a STALE scratch copy (`run-1794644279.sqlite`,
from an earlier gate) while the server served the fresh one — the stale file's mtime moved
at the exact second the red run ended, and it had no `-wal`/`-shm` beside it (no server).
Both specs write fixtures through `node:sqlite` on `DB_PATH`, so every fixture landed in a
database nobody served: „Received length: 0" and „Expected 0, Received 3" are that, and
„identical in three configurations" only proved the three runs shared the mistake.
Re-run with `DB_PATH="$(cat current-db)"` for server, seed AND Playwright: the two files
109 passed; the whole targeted set (13 files) **433 passed / 3 skipped / 0 failed**.
Rule: the seed's exit-1 check
guards the SEED's `DB_PATH` only — nothing checks the Playwright process's. A block of
`DB_PATH`-gated tests failing with empty reads right after a direct-DB fixture write is
this before it is anything else; read the path back, do not build a baseline theory.

## PO 2026-11-14 — the compact / expanded redesign (TC-T6)

### 10. What changed, and why

Second staging look: the PO wanted „naozaj stručný rebríček" (place, name, number) with the
rest one click away, and asked whether to list every coffee or ten. Decided: **two states,
one control, on every viewport** (22 §UC-TC-002 item 4).

- **The cut moved from the helper to the view.** `rankTopCoffees()` returns EVERY eligible
  coffee per type, in the same order (exact share → more offered → `localeCompare('sk')`);
  `top` (5/5/5/3) is now only how many the compact view shows —
  `PortalTopCoffees.vue shownItems = showAll ? items : items.slice(0, top)`. Not „ten": the
  longest production list is 16 entries, short enough to show whole, and a second cut would
  be a second number to explain. The response KEY SETS are unchanged (the §2 closed-key pin
  did not move); only `items.length` grew.
- **`tied` is over the whole list again** (third position on this in one day — see the
  strikes in §1 and §7). The „among SHOWN only" rule existed to stop a lone „Delené 5.
  miesto" whose partner was cut; with no cut in the helper there is no „shown" there, and on
  the screen ~~the label is a DETAIL that only the expanded view renders — where every partner
  is visible~~ no label is rendered at all since TC-T7 (§12): a tie is two rows wearing the
  same rank number. A 5th/6th tie now marks both entries in the API.
- **Compact row** = rank box · name · share, plus a short **„v ponuke {X} z {N}"**
  (`.tc-avail`, `data-testid="top-offered"`): 12 px (13 px ≥ 768 px), weight 400,
  `--ink-dim`, `white-space: nowrap`, a SIBLING of the name span inside `.tc-text`
  (`flex:1; min-width:0; overflow-wrap:anywhere`) with a literal `{{ ' ' }}` before it. So it
  shares the name's line when it fits and drops under the name as ONE unbroken unit when it
  does not. Measured on the gate DB (N = 8) at 390 px: „Brazil Caramelo" keeps it inline;
  „Highlander espresso blend", „Peru La Cima Washed" push it to a small second line; a name
  that itself wraps carries it after its last word. Desktop: always one line. The PO's own
  wording „Dostupná v 4 z 10 objednávok" was NOT used — it is ~2× as wide and would wrap on
  nearly every phone row, which is the opposite of the ask; the unit of the second number is
  given by the line above the list („Top 5 · 10 objednávok"). Switching is one line
  (`offeredShort`) + the spec's `expectedShort`.
- **One button** `top-expand` under the list (`.btn.block`, `aria-expanded`,
  `aria-controls="tc-list"`): ~~„Celý rebríček a podrobnosti"~~ „Zobraziť všetky kávy"
  (TC-T7, §12) ↔ „Zobraziť menej". Nothing
  inside the list is a control in either state. `showAll` belongs to the VIEW, not the tab:
  switching types keeps it. Collapsing calls `scrollIntoView({ block: 'nearest' })` on the
  button — the list above it just lost up to 11 rows ~~+ the card~~, and without it the
  friend is left looking at the footer.
- ~~**Expanded** = every entry with its detail (bar, the full „V ponuke v X z N objednávok" —
  it REPLACES the short text, a row never carries two `top-offered`), the note, the tie
  label, the meaning sentence above the list, the „Ako sa to počíta" card below it.~~
  — SUPERSEDED by TC-T7 (§12): expanded = every entry, as the SAME row, and nothing else.
- **The line above the list** says „Celý rebríček · {N} …" only when expanded AND ~~the type has
  items~~ the type has MORE items than `top` (TC-T7); ~~a type with no eligible coffee~~ any
  other type keeps „Top 5 · 1 objednávka" in either state (there is no longer list to call
  „celý", and no button to have expanded it from).
- **The card's visibility is ONE computed**, ~~`showHow = showAll || (!loading && !listRendered)`:
  beside the expanded ranking, and~~ `showHow = howOpen || (!loading && !listRendered)`
  (TC-T7, §12): once the link opened it, and wherever there is no ranking to expand (no
  counted order, an empty type) — otherwise the explanation would be unreachable exactly
  where the friend has the most reason to ask. The „Ako sa to počíta?" link is always
  rendered; it sets ~~`showAll = true`~~ `howOpen = true`, awaits `nextTick`, then
  scrolls/focuses `#vypocet`. It never collapses, and a second press only scrolls.
- No `matchMedia` is left in the component: the phone/desktop difference is CSS only (the
  760 px column, the 13 px short text).

### 11. Tests (§3b–§3e rewritten; 45 tests in the file, all green on a fresh gate DB)

⚠ Read with §12: TC-T7 rewrote the same sections again (46 tests). The struck claims below
are the ones that no longer hold.

- Every content assertion runs in BOTH states through `setExpanded(page, want)`; expected
  values are still read off the response the PAGE received (`compactOf(t)` = the same
  `items.slice(0, t.top)` the view takes; `expectedShort` ~~/`expectedLong`~~ — the long
  sentence and its helper are gone, §12).
- Non-vacuity: the compact test asserts `cut > 0` — some live type has MORE eligible coffees
  than `top`, otherwise „compact shows only `top`" passes on a list that was never longer.
- The short-text pin is computed-style + geometry, not copy: 12 px / 400 against the name's
  700, a sibling of the name (not inside the `data-user-copy` span — it is app copy and must
  stay in the vocabulary sweep), same line as a short name (gap 1–12 px), ONE client rect
  when it wraps under a long name (`nowrap` deleted ⇒ two rects), short row < 60 px tall.
- „No control inside the list" is asserted in both states (`[aria-expanded]`, `button`,
  `.tc-chev` count 0 under `#tc-list`) — the previous design's per-row buttons would red it.
- 320 px overflow, the vocabulary sweep, names-are-data and D11 each run compact AND
  expanded; D11's positive control (the card's „10 kg" example IS on the page) moved behind
  ~~the expand~~ the LINK (TC-T7), since the card is absent beside a ranking until asked for.
- ~~⚠ Trap for the next edit: `top-offered` is the testid of BOTH texts (short in compact,
  sentence in expanded) by design — one fact, two registers. A locator that expects the
  sentence must expand first; `toHaveCount(items.length)` holds in both states only because
  the two are mutually exclusive (`v-if="!showAll"` / the detail's `v-if="showAll"`).~~
  — GONE with the sentence (TC-T7): `top-offered` is ONE text, the short one, in both states.

## PO 2026-11-14 — the button only adds coffees (TC-T7)

### 12. What changed, and why

Third staging look, the PO's words: „V tom rozšírenom zozname … je príliš veľa informácií,
alebo tie jednotlivé elementy … sú príliš vysoké. … to tlačidlo … upravme tak, aby iba
pridalo viacej káv do zoznamu. Nič iné to neurobí, čiže tie objekty, ako sú, ostanú. Nebude
sa tam pridávať ten progress bar ani nič ďalšie. … veľkosť toho elementu sa nebude meniť,
iba sa pridá kompletný zoznam káv." So: **ONE ROW SHAPE, TWO LIST LENGTHS** (22 §UC-TC-002
item 4 as amended, §UC-TC-003's new preface). Frontend only — the helper, the route and the
API payload did not move (`note` / `tied` are still published; nothing renders them).

- **The row is the compact row, always**: rank box · name · small „v ponuke {X} z {N}" ·
  share. `.tc-detail` / `.tc-bar` / `.tc-meta` / `.tc-tie` and the testids `top-detail`,
  `top-note`, `top-tie` are DELETED from the component (template and CSS). `showAll` now
  feeds exactly three things: `shownItems`, the button's label/`aria-expanded`, and the
  line above the list.
- **What TC-T6's details became** (each a decision, each PO-reviewable on staging):
  - the share BAR — gone; the percentage is the number.
  - the full sentence „V ponuke v X z N objednávok" — gone; the short text says it in both
    states (`ordersGenitiveLabel` had no other caller and was deleted from `plural.js`).
  - the D7 note „Všetky praženia spolu" — not rendered; the card's first „Dobré vedieť"
    line already says „Všetky praženia Brazil Caramelo sa počítajú ako jedna káva."
  - „Delené N. miesto" — not rendered; a tie is two rows wearing the same rank number
    (competition ranking). ⚠ The compact list can therefore end on a rank whose partner is
    the first row the button adds — acceptable, since there is no label to dangle.
  - the meaning sentence — moved INTO the card as its lead paragraph (`.tc-meaning`, still
    `data-testid="top-meaning"`, rendered once).
- **Button label „Zobraziť všetky kávy" ↔ „Zobraziť menej"** — „Celý rebríček a podrobnosti"
  promised details that no longer come. **And it is `v-if="hasMore"`** (`items.length >
  top`): a type with exactly `top` coffees or fewer has NO button, because pressing it would
  change nothing but the wording of a line.
- **The card is its own disclosure** (`howOpen`): the TC-T6 coupling „expanded ⇒ card" was
  exactly the „something else" the PO ruled out. The link opens + scrolls + focuses; it is
  never a toggle and never touches `showAll`. The auto-shown case (no ranking on screen)
  is unchanged. `howOpen` is view state like `showAll`: tab switches keep it, leaving the
  view resets it.

### 13. Tests (§3b / §3d / §3e rewritten again; **46 tests, 46 passed**, fresh gate DB)

- **The PO's sentence is one assertion, on both viewports**: `rowSnapshots(page)` =
  `{ outerHTML, height (0.1 px) }` per `top-item`; the first `top` rows before the press
  must `toEqual` the same rows after it, and again after collapsing. MUTATION (measured):
  `:style="showAll ? { paddingBottom: '18px' } : null"` on `.tc-row` ⇒ exactly the desktop
  and the phone test red (2 failed / 44 passed); restored ⇒ 46 passed.
- `expectNoDetails(page, where)` — `top-detail` / `top-note` / `top-tie` count 0 and no
  `.tc-bar, .tc-bar-fill, .tc-detail, .tc-meta` under the list — runs compact, expanded,
  and with the card open. The API-side non-vacuity stays: the gate DB's answer DOES carry a
  `note` and `tied: true` entries, so „not rendered" is not „nothing to render".
- `expandable(body)` picks a live type with `items.length > top`; `setExpanded()` asserts
  the button count is 1, so it may only be called on such a tab — the walks select one
  first (the first tab is not guaranteed to have a button any more).
- New mocked test: types with exactly `top` (5 and 3) or fewer coffees have no button and
  keep „Top N" while a sibling type IS expanded.
- The link test runs at 375×560 so the card is below the fold even under the compact list;
  it pins: no card before the click, card on top after it (`elementFromPoint`), the list
  untouched (`aria-expanded` false, row count, line text, `rowSnapshots`), the button then
  adding rows with the card staying, a second link press only scrolling, collapse leaving
  the card, and heading → meaning → first step order inside the card.
- §1's plural test now asserts `plural.ordersGenitiveLabel` is `undefined` — a re-added
  genitive helper with no caller reds.

