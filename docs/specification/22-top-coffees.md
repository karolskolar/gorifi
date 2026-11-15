# 22 — „Top 5 káv" (favourite coffees per type)

> Scope: a fifth friend-portal view, reachable from the drawer, that ranks the circle's
> favourite coffees **per type** (Espresso, Filter, Filter Special, Kapsule) by their
> **share of the type's sales while they were on offer** — so a coffee that was offered
> in two orders is not at a disadvantage against one offered in ten. Read-only: one new
> friend-authenticated `GET`, one pure helper, one new view component. No schema change,
> no migration, no write anywhere.
> Out of scope: any admin surface (admin keeps `routes/analytics.js`), per-friend
> statistics, kilograms/amounts on the friend surface (PO: never show volumes there),
> a period label („február – november 2026" in the prototype — DROPPED, see D6),
> history/trends, caching.
> Actors: **Friend** — reads the ranking. **Guest**, **anonymous** — no access.
> **Admin** — nothing new.
> Sources: PO conversation 2026-11-13/14; prototype artifact
> https://claude.ai/artifact/MUEGvCn6TeFNwzyi84kxkJ (Version 8) — a local copy of its
> three artboards is named in the task brief (`Main.dc.html` = phone, `Desktop.dc.html`,
> `Menu.dc.html`). The prototype is the visual + copy reference; its NUMBERS are sample
> data and are never hard-coded.

## Decisions (PO, 2026-11-13/14)

| # | Decision |
|---|---|
| D1 | **Counted orders** = `order_cycles` with `COALESCE(type,'coffee') = 'coffee' AND status IN ('locked','completed')` — the predicate `routes/analytics.js /coffee` already uses. An open or planned order never counts, so the ranking moves exactly once per order: when it is locked. Nothing is stored; everything is computed on request. |
| D2 | **Metric** = pooled share: `Σ amount of the coffee ÷ Σ amount of its whole type`, both summed over **only the counted orders in which the coffee was on offer**. One division over the pooled sums — NOT an average of per-order shares (a bigger order weighs more). |
| D3 | **Amount** = kilograms for Espresso / Filter / Filter Special, **packs** (`quantity`) for Kapsule. |
| D4 | **Eligibility**: offered in **≥ 2** counted orders. |
| D5 | **Top 5** for Espresso, Filter, Filter Special; **Top 3** for Kapsule. **⚠ Amended PO 2026-11-14 (the compact/expanded redesign, §UC-TC-002 item 4):** `top` is how many the COMPACT view shows — ~~the size of the ranking~~. The helper returns the WHOLE eligible ranking; the view slices `items.slice(0, top)` while compact and shows everything once expanded. |
| D6 | **No period label.** `order_cycles` has no reliable month (`created_at` is the month BEFORE the name's, `expected_date` is free text, `opens_at`/`closes_at` are mostly unset historically). The line above the list is „Top 5 · {N} objednávok" only. |
| D7 | **Brazil Caramelo is ONE coffee**: every catalogue coffee whose normalised name starts with „brazil caramelo", is not a capsule and is not a decaf (name contains „decaf…" or „bez kofe…") merges into one entry per type, displayed „Brazil Caramelo" with the note „Všetky praženia spolu" (**TC-T7, PO 2026-11-14: the note stays in the API's `note` but the list no longer renders it — the merge is said once, in the card's first „Dobré vedieť" line**). A NAME rule, never an id list — a future roast merges by itself. Capsule Caramelo and „Brazil Caramelo Decaf Espresso" stay their own coffees. |
| D8 | Every other catalogue coffee is its own entry — „Colombia, Popayan Reserve - Washed" and „Colombia Popeye Washed" stay TWO coffees (PO checked; no merge). |
| D9 | **Ties**: coffees whose share is equal at ONE decimal share a rank („Delené 4. miesto"), competition ranking (1, 2, 3, 4, 4). ~~`tied` is true only when the entry ties with another SHOWN entry — a partner lost to the top-N cut never produces a lone „Delené 5. miesto".~~ **PO 2026-11-14:** there is no cut in the helper any more, so `tied` is decided over the WHOLE list (a 5th/6th-place tie marks both). ~~No lone label can reach a screen: „Delené N. miesto" is a DETAIL, rendered only in the expanded view, which shows every entry.~~ **TC-T7 (same day): NO tie label is rendered at all — a tie is two rows wearing the same rank number (the compact list may therefore end on a „5" whose partner is the first row the button adds). `tied` stays in the payload.** |
| D10 | **Per-type N** („z {N} objednávok") = the number of counted orders in which that TYPE was offered at all — so Filter Special, which joined later, counts from its own first order. |
| D11 | **No kilograms, packs or money** ever reach the friend surface — the API publishes shares and order counts only. |

## Data rules

- **Coffee identity** = `products.source_coffee_product_id` → `coffee_products(id, name, purpose)`.
  A `products` row with a NULL source id is ignored everywhere (sales AND type totals).
- **Type** = the CATALOGUE's `coffee_products.purpose`: `Espresso`, `Filter`,
  `Filter Special`, and capsules under BOTH spellings `Nespresso` / `Kapsule` (one
  bucket, key `capsules`, label „Kapsule"). Any other purpose (Brew Bags, …) is not ranked.
- **Offered** = a (coffee, counted order) pair that a friend could actually order:
  a `products` row with `active = 1`, **or** a pair that has a counted sale (a coffee
  removed after somebody ordered it was on offer). ~~every `products` row~~ — review
  2026-11-14: the admin's catalogue untick and product DELETE only set `active = 0`, so a
  coffee ticked by mistake and unticked would otherwise count as an order it was never
  sold in (measured on production: capsule „Brazil San Rafael" 9 → 8 orders, 12,8 → 14,3 %;
  no rank moves). The route selects `active`; the RULE lives in the helper.
- **Sales** = friend lines (`order_items` ⋈ `orders`, `orders.status = 'submitted'`)
  **plus** guest lines (`guest_order_items` ⋈ `guest_orders` ⋈ `guest_order_links`,
  `COALESCE(guest_orders.status,'submitted') <> 'cancelled'`), cycle from `orders.cycle_id`
  / `guest_order_links.cycle_id`. Guests are merged in JS as a second query — never a
  second `LEFT JOIN` (CLAUDE.md, guest aggregates) — and that query is
  `helpers/guest-aggregation.js`'s, the one home of the guest half, not a re-inlined join.
- **kg per line** = `quantity × kg(variant)`; an unknown variant weighs 0 (dropped, never
  guessed). Reuse `helpers/analytics.js variantToKg()` if — and only if — it gives the
  PHYSICAL weight for every variant in the reference table
  `{250g:.25, 500g:.5, 1kg:1, 150g:.15, 200g:.2, 20pc5g:.1, 8pc12g:.096}`; otherwise the
  helper carries its own table and says why.
- ~~**Top-N cut**~~ **Order** (PO 2026-11-14: the helper no longer cuts — `items` is every
  eligible coffee): sort by exact share desc, then more offered orders first, then name
  (`localeCompare('sk')`) — deterministic. ~~exactly N entries, no overflow on a boundary
  tie~~ → the COMPACT view shows exactly `top` entries (`items.slice(0, top)`), so a
  boundary tie still never overflows it.
- A type with no eligible coffee returns `items: []`; a type never offered returns
  `orders_count: 0`.

## API

`GET /api/top-coffees` — friend-authenticated (`validateFriendAuth(req)`, Bearer session
or legacy shared password; its error/status passed through), read-only, no body, no query
parameter, no limiter (an authenticated read like the other friend GETs), `Cache-Control:
no-store`. Own router `backend/src/routes/top-coffees.js` (its input SELECTs live in
`helpers/top-coffees-data.js loadTopCoffeeInputs()` since module 23, which reads the same
rows for „Ochutnané N z M" — one loader, two callers), mounted UNGUARDED at
`/api/top-coffees` in `index.js` (the route gates itself). It is NOT an admin route and
must never join `ADMIN_ENDPOINTS`; an admin token alone is not a friend identity → 401.

```json
{
  "orders_count": 10,
  "types": [
    {
      "key": "espresso", "label": "Espresso", "top": 5, "orders_count": 10,
      "items": [
        { "rank": 1, "tied": false, "name": "Brazil Caramelo", "note": "Všetky praženia spolu",
          "share": 25.2, "offered_count": 10 }
      ]
    }
  ]
}
```

- `types` is ALWAYS the four types in the fixed order espresso, filter, filter_special,
  capsules. `share` is a number rounded to one decimal; `note` is `null` unless D7.
- **PO 2026-11-14:** `items` is the WHOLE eligible ranking in order (~~at most `top`
  entries~~); `top` (5 / 5 / 5 / 3) says how many the compact view shows. The key sets did
  not change.
- Key set is closed: no kg, no packs, no money, no ids, no friend data (D11).

## Homes

- `backend/src/helpers/top-coffees.js` — PURE (no DB import, so a spec imports it with
  plain `node`): the type table, the capsule test, the Caramelo name rule, and
  `rankTopCoffees({ cycles, catalog, offered, sales })` → the response object. ~~The route
  does the four SELECTs and nothing else.~~ The four SELECTs are
  `helpers/top-coffees-data.js loadTopCoffeeInputs()` (module 23 — the route and
  `routes/my-stats.js` both call it; it selects and nothing else). This is the ONE home of
  the metric.
- `frontend/src/components/PortalTopCoffees.vue` — the whole view (as `PortalExplainer.vue`
  is for its view): owns its fetch (`loadSeq`-guarded), the selected type, ~~the expanded
  rows~~ the list length (`showAll`) and the card's disclosure (`howOpen`, TC-T7) as local
  state — it lives inside the session subtree, so logout destroys it.
  `<style scoped>` only; no `friends-theme.css` edit.
- `frontend/src/lib/plural.js` — ~~the two count-agreeing forms~~ the ONE count-agreeing
  form this view needs („{N} objednávok" nominative-counted: 1 objednávka / 2–4 objednávky /
  5+ objednávok — `ordersLabel`). ~~„z {N} objednávok" genitive: 1 objednávky / else
  objednávok~~ — `ordersGenitiveLabel` was DELETED with the full sentence that used it
  (TC-T7); the row's short „v ponuke {X} z {N}" needs no noun.
- `frontend/src/lib/features.js` — `TOP_COFFEES_NEW_BADGE` (the drawer row's „Nové"
  badge; ~~`= true`, one flip retires it — a „new" badge has no natural end~~ → on through
  `NEW_BADGES_LAST_DAY` = 2026-12-03 and off by itself from the next day, PO 2026-11-15
  „Po 3.12. vypni"; one date for this badge and module 23's — learnings 17 §24).

## UC-TC-001 — Open the ranking from the menu

1. Route `/top-kav` (`name: 'friend-top'`, `meta: { view: 'top' }`), the SAME
   `FriendPortal.vue` component and NO auth guard, like the other four — anonymous ⇒ the
   login state on the same URL.
2. Drawer row after „Zostatok a platby", before „Zdieľať s kolegami": label „Top 5 káv",
   sub „Najobľúbenejšie kávy podľa typu", a trophy icon (new entry in
   `components/neo/icons.js`; paths in `Menu.dc.html`), badge „Nové" while
   `TOP_COFFEES_NEW_BADGE` (= through `NEW_BADGES_LAST_DAY`, see above; neutral/accent tone — it is not a money badge and must not
   reuse `danger`/`ok` semantics). `on` like every other view row.
3. Appbar subtitle on the view: „Top 5 káv". Menu button, not a back chevron.

## UC-TC-002 — Read the ranking

1. One-row, horizontally scrolling type tabs (the catalogue's `.cat-tabs`/`.tab`
   pattern — `role="tablist"`/`tab`/`aria-selected`): Espresso · Filter · Filter Special ·
   Kapsule. A type with `orders_count === 0` has no tab. First tab selected on entry.
2. Line above the list: „Top {top} · {N} objednávok" (D6, `plural.js`) — **and, expanded
   over ~~a non-empty list~~ a list LONGER than `top` (PO 2026-11-14; narrowed by TC-T7 —
   the wording changes only when the press actually added rows), „Celý rebríček · {N}
   objednávok"**; a type with `top` eligible coffees or fewer keeps the „Top {top} · …"
   wording in either state.
   2a. **(PO 2026-11-14, after the first staging look)** Under that line, above a
   NON-EMPTY list only (`data-testid="top-meaning"`): „Percento ukazuje, akú časť všetkého
   predaného v tomto type tvorila daná káva – spolu za všetky objednávky, v ktorých bola
   v ponuke." — the friend must not need the „Ako sa to počíta" card to read the number.
   ~~**⚠ Amended the same day (the compact/expanded redesign): the sentence is a DETAIL —
   rendered only in the EXPANDED view; the compact list carries no sentence.**~~
   **⚠ SUPERSEDED again, TC-T7 (PO 2026-11-14, third staging look): the sentence left the
   list for good — it is the LEAD paragraph of the „Ako sa to počíta" card (§UC-TC-003),
   still `data-testid="top-meaning"`, rendered exactly once and never above the list.**
3. Each coffee: rank box, name, share as „25,2 %" (Slovak decimal comma, ordinary space
   before %). Rank 1 is highlighted as in the prototype.
4. ~~**Phone** (< 768 px): compact rows; a chevron button (`aria-expanded`) reveals the
   detail — share bar, „V ponuke v {X} z {N} objednávok", the note (D7), and „Delené
   {rank}. miesto" on a tie. **Desktop** (≥ 768 px): the detail is always visible, no
   chevron~~ — **SUPERSEDED, PO 2026-11-14 (second staging look: „naozaj stručný
   rebríček", with the rest one click away). TWO STATES, ONE CONTROL, on every viewport —
   and AMENDED the same day by TC-T7 (third staging look: the expanded rows were too tall
   and said too much; „to tlačidlo … iba pridá viacej káv do zoznamu. Nič iné to neurobí …
   veľkosť toho elementu sa nebude meniť"): ONE ROW SHAPE, TWO LIST LENGTHS. The struck
   parts below are TC-T6's; the row described under „Compact" is the row in BOTH states.**
   - **Compact (the default):** the first `top` entries only. A row is rank box, name,
     share — plus the short **„v ponuke {X} z {N}"** right after the name
     (`data-testid="top-offered"`, class `tc-avail`: 12 px (13 px ≥ 768 px), weight 400,
     `--ink-dim`, `white-space: nowrap`; a SIBLING of the name span, never inside it). It
     sits on the name's own line when it fits and wraps under the name as ONE unit when it
     does not — it never costs a short-named row a second line. The second number is
     explained by the line above the list („Top 5 · {N} objednávok"). No bar, no note, no
     tie label, no meaning sentence ~~, no „Ako sa to počíta" card~~ (the card is its own
     disclosure now — §UC-TC-003).
   - **One button under the list** (`data-testid="top-expand"`, `.btn.block`,
     `aria-expanded`, `aria-controls` = the list's id): ~~„Celý rebríček a podrobnosti"~~
     **„Zobraziť všetky kávy"** (TC-T7 — there are no „podrobnosti" to promise) ↔
     „Zobraziť menej". NOTHING inside the list is a control in either state (~~a chevron
     per row~~). The state belongs to the VIEW: switching the type tab keeps it; leaving
     the view resets it. ~~A type with no eligible coffee has no button.~~ **A type with
     `top` eligible coffees or fewer has NO button (TC-T7): a control that would add
     nothing is not rendered.**
   - **Expanded:** EVERY eligible coffee (not 10 — the PO's alternative, declined: the
     longest production list is 16) ~~, each with its detail — share bar, „V ponuke v {X} z
     {N} objednávok" (the full sentence REPLACES the short text; a row never carries
     both), the note (D7), „Delené {rank}. miesto" on a tie — plus the meaning sentence
     (2a) above the list and the „Ako sa to počíta" card under it~~ **— and NOTHING else
     (TC-T7). The first `top` rows are the same markup at the same height as before the
     press; the added rows are that same row. No bar, no full sentence, no note, no tie
     label, no meaning sentence, no card comes with the press (pinned by an
     `outerHTML` + height snapshot of the first `top` rows before/after, on both
     viewports).** Collapsing scrolls the button back into view (`block: 'nearest'`).
   - Content in a centred ~760 px column on a desktop (unchanged).
5. States: loading; error („Rebríček sa nepodarilo načítať." + a retry button); a
   selected type with no coffee yet / no type at all → „Rebríček sa zobrazí, keď budú
   aspoň dve uzavreté objednávky." Re-read on every entry to the view.

## UC-TC-003 — „Ako sa to počíta?"

~~**⚠ PO 2026-11-14 (the compact/expanded redesign):** the card is a DETAIL — it exists on
the page beside the EXPANDED ranking, and wherever there is no ranking to expand (no
counted order at all, or a selected type with no eligible coffee), never beside the
compact list. The link (always rendered) therefore EXPANDS the ranking first and then
scrolls to the card; pressed while already expanded it only scrolls, and it never
collapses.~~

**⚠ SUPERSEDED, TC-T7 (PO 2026-11-14, third staging look — the button may do nothing but
add coffees):** the card is its OWN disclosure, decoupled from the list length.
- Beside a ranking it is NOT on the page until the friend presses the link „Ako sa to
  počíta?" (always rendered). The link OPENS the card (`howOpen`), scrolls to it and
  focuses it; pressed again it only scrolls. It is never a toggle and it never changes the
  list (`aria-expanded` of `top-expand`, the row count and the line above the list are
  untouched). Once open, the card stays for the visit — the button neither brings nor
  removes it; leaving the view resets it.
- Where there is NO ranking on screen (no counted order at all, an error, or a selected
  type with no eligible coffee) the card is shown by itself, as before.
- The card LEADS with the meaning sentence (§UC-TC-002 item 2a), before the three steps.
- The Caramelo merge (D7) is stated only here („Všetky praženia Brazil Caramelo sa
  počítajú ako jedna káva.") — the list carries no note.

A link under the page heading (as in the prototype — ~~under the list~~) scrolls to a card on the same page (`id="vypocet"`) with the three
steps, the invented-numbers example and „Dobré vedieť" — copy taken ~~VERBATIM~~ from the
prototype (`Main.dc.html`) **except the example (PO 2026-11-14): „Káva bola v ponuke v 3
objednávkach. Vo všetkých troch sa spolu predalo 10 kg espressa, z toho 2,5 kg pripadlo na
túto kávu." / „2,5 kg ÷ 10 kg = 25 %" / „Sčítavajú sa vždy všetky objednávky, v ktorých
bola káva v ponuke – najmenej dve." — the 10 kg must read as a SUM over several orders,
never as one order's volume**; TY/vy-neutral, no gendered participles, no „kolo/cyklus",
no `/uzamk/i`. The last two „Dobré vedieť" lines are the number-free V8 ones:
„Typ kávy, ktorý pribudol neskôr, sa počíta len z objednávok, v ktorých bol v ponuke." /
„Rebríček sa prepočíta po každej uzavretej objednávke."

## Existing pins this module moves (grep `e2e/` — do not trust this list)

- `self-hosted-fonts.spec.js` — the new route joins the zero-external-requests sweep.
- `portal-shell.spec.js`, `portal-appbar.spec.js` — the route → view / subtitle tables
  („four routes") become five.
- `portal-menu.spec.js` — row order/count, and `drawer(page).locator('.badge')`
  `toHaveCount(1)` (the „Nové" badge is a second `.badge`): scope those pins to the
  balance row, never weaken them to „≥ 1".
- `api-security.spec.js` — `/api/top-coffees` is NOT in `ADMIN_ENDPOINTS`; pin its 401
  without auth and with an admin token only.
- `router.js`'s header comment and CLAUDE.md's „the four friend routes" → five, struck
  with a pointer where they are stated as rules.

## Tasks

| Id | Task | Owner |
|---|---|---|
| TC-T1 | `helpers/top-coffees.js` + its node-importing spec (`e2e/tests/top-coffees.spec.js` §1: synthetic rows pinning D2 pooled-not-averaged, D3, D4, D5, D7 incl. the comma spelling / capsule / decaf exclusions, D8, D9, D10, the cut order, unknown variant, cancelled guest) | implementer |
| TC-T2 | `routes/top-coffees.js` + mount + API tests (auth, closed key set, status predicate: an `open` order does not move the answer) | implementer |
| TC-T3 | Route, drawer row, icon, subtitle, `PortalTopCoffees.vue`, `api.js`, `plural.js`, `features.js` | implementer |
| TC-T4 | UI e2e (drawer → view, tabs, ~~expand on phone, always-open on desktop~~ compact by default + the ONE expand control on both viewports (PO 2026-11-14), 320 px no overflow, vocabulary) + the moved pins above | e2e-tester |
| TC-T6 | PO 2026-11-14 redesign: helper returns the whole eligible list, compact Top N with the inline „v ponuke X z N", one `top-expand` button, details/meaning/card only expanded; §3b–§3e rewritten | orchestrator |
| TC-T7 | PO 2026-11-14 (third staging look): the button ONLY adds rows — one row shape in both states (no bar / sentence / note / tie label), label „Zobraziť všetky kávy", no button when nothing to add, the card decoupled (opened by its link, leads with the meaning sentence), `ordersGenitiveLabel` deleted; §3b/§3d/§3e rewritten | orchestrator |
| TC-T5 | `docs/learnings/16-top-coffees.md`, CLAUDE.md table row + one-line rules, PROGRESS.md rows | implementer |

## Verification

Targeted spec files only, `--workers=1`, per `e2e/README.md`; reconcile the files that RAN
against the files asked for. The orchestrator additionally runs the pure helper against a
read-only production extract and compares it with the prototype's ten-order numbers.
