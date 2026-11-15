# 23 — „Moja káva v číslach" (a friend's own statistics)

> Scope: a friend's personal coffee statistics, shown as **three tabs inside the existing
> „Moje objednávky" view** — Objednávky (totals card + the order history that was already
> there), Moje kávy, V čase. Read-only: one new friend-authenticated `GET`, one pure
> helper, one view component, one display-arithmetic lib. No schema change, no migration,
> no write anywhere, **no new route and no new menu row**.
> ⚠ ~~No schema change, no write anywhere~~ — superseded for ONE column by M9 / UC-MS-006
> (2026-11-14): `friends.cup_grams`, written by the existing profile PATCH. Still no new route.
> ⚠ M10 / UC-MS-007 (2026-11-14) changed the first tab's card: the money moved into the hero
> beside the weight and the top-left tile is „Ušetrené oproti e-shopu". Payload 15 → 16 keys.
> ⚠ M10's formula was corrected 2026-11-15 (MS-T9a): a 30 % DISCOUNT off the e-shop price,
> saving = paid × 30 / 70 — not 30 % of paid.
> Out of scope (PO 2026-11-14): any comparison with other friends („porovnanie s ostatnými"
> — parked, not built), an admin surface, guests, bakery, export, caching, history older
> than the data (nothing is stored; everything is computed on request).
> Actors: **Friend** — reads their OWN figures. **Guest**, **anonymous**, **another
> friend** — no access. **Admin** — nothing new (an admin token is not a friend).
> Sources: PO conversation 2026-11-14; design canvas
> https://claude.ai/artifact/DXxveFQ4hjg2JKNrahtNGt (Version 16, „ukážka A" + the tab
> navigation). The canvas is the visual + copy reference; its NUMBERS are three real
> members' figures used as samples and are never hard-coded.

## Decisions (PO, 2026-11-14)

| # | Decision |
|---|---|
| M1 | **Navigation = three tabs inside „Moje objednávky"**, never separate menu rows: `Objednávky` · `Moje kávy` · `V čase`. The tab is a `?tab=` query on `/moje-objednavky` (`kavy`, `v-case`; the first tab has none), so a tab is linkable, survives a reload and Back, and every address a friend already knows keeps meaning what it meant. |
| M2 | **Counted orders** = the friend's `orders.status = 'submitted'` rows in **counted rounds**: module 22's D1 (`COALESCE(type,'coffee') = 'coffee'` and `status IN ('locked','completed')`) minus the `_placeholder` round. An open or planned order never counts — the figures move once per order, when it is closed. |
| M3 | **Packs = 250 g equivalents.** Coffee is sold in 150 g, 200 g, 250 g, 500 g and 1 kg packs, so a raw pack count means nothing; the tile shows `grams ÷ 250`, rounded, with „≈" when the division leaves a remainder, and says „v prepočte na 250 g". |
| M4 | **„Ochutnané N z M"** = how many of the circle's top coffees (module 22's ranking, cut to its `top`) the friend has ordered, per type. It publishes rank, name and share only — module 22's D11 (no kg / packs / money about the circle) holds. |
| M5 | **„Káva v čase"** = one bar per counted round, per year, with a tappable detail; plus the longest unbroken run, the biggest order and a cup estimate (~~18 g per cup~~ → the friend's own dose, 18 g until chosen — M9). |
| M6 | **No comparison with others** — no percentile, no „more than X % of friends", no ranking of people. |
| M7 | **Money = goods only.** `total` sums `orders.total` (never `delivery_fee`); the Packeta fees are reported separately, in one sentence under the card. |
| M8 | **Guests never count** — these are per-friend figures (CLAUDE.md, guest aggregates). |
| M9 | **The dose per cup is the friend's own** (PO 2026-11-14, after a member's „niektoré som robil z 15 g"): an optional profile setting „Káva na jednu šálku", a whole number **5–30 g**, stored in `friends.cup_grams`. NULL = never chosen = the default **18 g** (the shipped figure, so nobody's number moved). UC-MS-006. |
| M10 | **„Ušetrené oproti e-shopu"** (PO 2026-11-14): „všetka káva, ktorú si človek kúpil z Goriffee, je v e-shope o 30 % drahšia. Na Robovu kávu sa to nevzťahuje." ~~So saving = e-shop price − paid = **30 % of what the friend paid for Goriffee coffee**~~ **— SUPERSEDED, PO 2026-11-15: „Na podpultovke máme aplikovanú zľavu 30 % z ceny na e-shope." The 30 % is a DISCOUNT off the E-SHOP price, so the friend paid 70 % of it: saving = e-shop price − paid = paid ÷ 0.7 − paid = **paid × 30 / 70** (≈ 42.86 % of what the friend paid for Goriffee coffee; 223.27 EUR → 95.69 EUR).** Robo (and any other roastery) is outside it. The tile takes the top-left place of „Spolu za kávu", and the total money moves into the hero beside the weight („{kg} kg / {sum} EUR"). The other three tiles stay. UC-MS-007. ~~⚠ Read as stated — „30 % dearer in the e-shop" … (PO to confirm).~~ Confirmed the other way 2026-11-15 (MS-T9a): a different FORMULA, the same 30. |

## Data rules

All of them live in `backend/src/helpers/my-stats.js computeMyStats()` (PURE, no DB import).

- **Series** (`rounds`) = every counted round (M2), sorted by `created_at`, then `id`.
  Returned whole, also for a friend who never ordered — the chart needs the gaps.
- **Ordered** = the friend has a counted order in that round with at least one line
  whose quantity is a finite number > 0. A submitted order with no such line ordered
  nothing: its round is a gap and its money is not counted. A weightless line (`unit`)
  DOES make the round ordered — it adds money, 0 g.
- **`orders_count`** = the number of ordered rounds.
- **Grams per line** = `quantity × kg(variant)` with the PHYSICAL weight table
  (`helpers/analytics.js variantToKg`: `250g .25, 500g .5, 1kg 1, 150g .15, 200g .2,
  20pc5g .1, 8pc12g .096`), rounded to a gram. An unknown or non-string variant and
  `unit` weigh 0 (dropped, never guessed).
- **Money** is counted ONCE per ordered order from `orders.total`, never re-added from
  lines. A non-numeric total is 0. The Packeta fee is `orders.delivery_fee` when > 0.
- **`rounds_count`** = the length of the series FROM the friend's first ordered round —
  rounds before a friend joined are not „missed".
- **`since`** = the date (`YYYY-MM-DD`) of the earliest `submitted_at || created_at` among
  the counted orders.
- **Streak**: `longest` = the longest run of consecutive ordered rounds; `current` = the
  run that reaches the NEWEST counted round (0 when the newest was skipped).
- **`biggest`** = the ordered round with the highest total; a tie goes to the newer one.
- **Coffee identity** = module 22's `coffeeEntry()` (so Brazil Caramelo's roasts merge,
  D7 there). A line whose product has no catalogue coffee keeps its own name. Sorted by
  grams, then number of orders, then name (`localeCompare('sk')`).
- **Type** = the ranked type's label where the coffee is ranked by module 22, else the
  product's purpose, else „Ostatné". `share` = one decimal of the friend's total grams.
- **Roastery** = the catalogue row's, else the line's product roastery, else „Goriffee".
- **`goriffee_total`** (M10) = the sum of the SNAPSHOT `order_items.price × quantity` over the
  counted orders' WEIGHING lines whose resolved roastery (the rule one line up) is Goriffee
  (`isGoriffee()`: trimmed, case-insensitive, exact). A weightless line (`unit`, an unknown
  variant) is not coffee and is not in it; a non-numeric or non-positive price or quantity
  adds 0 (`lineMoney()`). It is the BASE only — the percentage is the display lib's. It is
  summed from LINES, so it is not `total` minus something: `total` stays `orders.total`
  (M7), and for an all-Goriffee friend the two agree only as far as the order totals were
  ever the sum of their lines.
- **Circle** = module 22's `rankTopCoffees()` over the same inputs the Top 5 route reads
  (`helpers/top-coffees-data.js loadTopCoffeeInputs()` — ONE loader for both routes), each
  type cut to its `top`, each item closed to `rank, tied, name, note, share, tasted`.
  `tasted` matches by (type, coffee name) against the friend's ranked coffees.

## API

`GET /api/my-stats/:friendId` — `backend/src/routes/my-stats.js`, mounted bare in `index.js`.

- **Identity first**: `requireFriendOwner(req, :friendId)` — anonymous, a dead Bearer or an
  admin token alone ⇒ 401; another friend's Bearer ⇒ 403 (before any row lookup, so an
  unknown id is no oracle). Then 404 `Priateľ nebol nájdený` for an id that names no
  friend (reachable only under the shared password). Never in `ADMIN_ENDPOINTS`; pinned
  in `api-security.spec.js FRIEND_IDENTITY_ENDPOINTS`.
- No body, no query parameter, no limiter, `Cache-Control: no-store`.
- The route only SELECTs: the friend's `orders` and `order_items` scoped by `friend_id`,
  with NO status/type predicate, and no guest table. Which rows count is the helper's.
- **Payload** (~~15~~ **16** keys, closed — `goriffee_total` joined with M10):
  `orders_count`, `rounds_count`, `since`, `grams`, `total`, `goriffee_total`, `avg_total`, `avg_grams`,
  `packeta { count, fee_total, fee|null }` (`fee` = the per-order fee when every Packeta
  order paid the same one), `streak { current, longest }`,
  `biggest { cycle_id, name, date, total, grams } | null`,
  `rounds [{ cycle_id, name, date, ordered, grams, total }]`,
  `coffees { distinct, items [{ name, note, type_key, type_label, grams, orders_count }] }`,
  `types [{ key, label, grams, share }]`, `roasteries [{ name, grams }]`,
  `circle [{ key, label, top, tasted_count, items [{ rank, tied, name, note, share, tasted }] }]`.

## Display rules

`frontend/src/lib/my-stats.js` (dependency-free; `my-stats.spec.js` §1 imports it with
plain `node`):

- `packsOf / packsCount / packsLabel` — M3: „48" / „≈ 48" / „≈ 48 × 250 g".
- `cupsEstimate(grams, cupGrams)` — ~~`grams ÷ 18`~~ `grams ÷ cupGramsOf(cupGrams)`, rounded to tens (to a
  whole cup under ten). `cupGramsOf()` = the friend's dose when it is a whole number in
  `MIN_CUP_GRAMS..MAX_CUP_GRAMS`, else `DEFAULT_CUP_GRAMS` (18) — the default's ONE home (M9).
- ~~`ESHOP_MARKUP_PCT` (30) … that percentage OF the base (223.27 → 66.98)~~
  `ESHOP_DISCOUNT_PCT` (30) + `eshopSaving(goriffeeTotal)` — M10 as corrected 2026-11-15:
  `base × PCT / (100 − PCT)`, in whole cents with ONE rounding (223.27 → 95.69, 100 → 42.86,
  70 → 30); anything that is not a positive number saves 0. The percentage's AND the
  formula's ONE home — the server publishes no saving and no percentage.
- `roundShortLabel(name, date)` — the bar's label: the month read from the round's NAME
  (Slovak stems, any case form → „Jan" … „Dec"), else the short date `D. M.`.
- `roundYear(name, date)` — a four-digit year in the name wins, else the date's year.
- `fmtShare` — one decimal, Slovak comma („66,5 %").
- `STATS_TABS`, `tabFromQuery`, `queryOfTab` — M1; an unknown `?tab=` is the first tab.
- kg = `lib/kg.js kgLabel()`, money = `lib/money.js fmtEur()`, dates = `lib/dates.js fmtDate()`.

## Homes

| What | Where |
|---|---|
| Which orders/rounds count, every figure | `backend/src/helpers/my-stats.js` (pure) |
| The circle ranking | module 22's `helpers/top-coffees.js` (unchanged rule; `coffeeEntry` exported) |
| The ranking's input rows | `backend/src/helpers/top-coffees-data.js loadTopCoffeeInputs()` — both routes |
| The route | `backend/src/routes/my-stats.js` |
| Display arithmetic + the tab ↔ query map | `frontend/src/lib/my-stats.js` |
| The dose per cup: bounds + body parser | `backend/src/helpers/my-stats.js` (`CUP_GRAMS_MIN/MAX`, `parseCupGrams`) — mirrored, pinned EQUAL, in the display lib |
| The dose per cup: the ONE writer | `backend/src/routes/friends.js` `PATCH /:id/profile` |
| The dose per cup: the default (18 g) | `frontend/src/lib/my-stats.js DEFAULT_CUP_GRAMS` — the server stores none |
| The e-shop comparison: which lines are Goriffee coffee, the base sum | `backend/src/helpers/my-stats.js` (`isGoriffee`, `lineMoney`, `goriffee_total`) |
| The e-shop comparison: the discount (30 % off the e-shop price) and the saving | `frontend/src/lib/my-stats.js` (~~`ESHOP_MARKUP_PCT`~~ `ESHOP_DISCOUNT_PCT`, `eshopSaving`) — the server stores none |
| The whole view (heading, tabs, three panels) | `frontend/src/components/PortalMyStats.vue` |
| Which tab is open, the history list's state | `frontend/src/views/FriendPortalSession.vue` (module 18's session rule) |
| Slovak count forms | `frontend/src/lib/plural.js` (`coffeesLabel`, `distinctCoffeesWord`, `ordersLocativeLabel`) |

## UC-MS-001 — Open the statistics from the menu

1. The drawer keeps its rows: **no new row** (M1). „Moje objednávky" leads to
   `/moje-objednavky` as before.
2. That row's sub-line is the fixed string **„História, moje kávy, káva v čase"** and it
   carries a „Nové" badge (`tone: 'acc'`) while `lib/features.js MY_STATS_NEW_BADGE` is
   true — which it is through `NEW_BADGES_LAST_DAY` (2026-12-03, PO 2026-11-15: „Po 3.12.
   vypni") and no longer from the next day, in the viewer's own calendar; the same date
   ends module 22's badge (MS-T10). **Supersedes 18 §UC-PI-004 item 2** („{n} objednávky · naposledy {cycleName}" /
   „Zatiaľ žiadne") — the row no longer needs the cycles feed to describe itself.
3. The landing makes no statistics request; the view fetches when it mounts (once per
   entry, `loadSeq`-guarded), and switching tabs fetches nothing.
4. The appbar subtitle stays „Moje objednávky" on all three tabs.

## UC-MS-002 — The tab bar

1. Heading (28 px / 34 px): „Moje **objednávky**" · „Moje **kávy**" · „Káva **v čase**".
2. `role="tablist"` of three `role="tab"` buttons (`#ms-tab-orders|coffees|time`), one
   `role="tabpanel"`. Roving tabindex; ArrowLeft/Right wrap, Home/End; a key moves AND
   selects.
3. Selecting a tab `router.replace`s the query (no history entry per tab). A deep link,
   a reload and an unknown value behave per M1.
4. The tabs sit in the page column (never fixed/sticky), each on ONE line down to 320 px.

## UC-MS-003 — Objednávky

1. With at least one counted order: the card „Moja káva v číslach" — chip „od {date}",
   the hero ~~„{kg} kg" + „kávy spolu v uzavretých objednávkach"~~ **„{kg} kg / {sum} EUR" +
   „kávy a suma za ňu spolu v uzavretých objednávkach" (UC-MS-007)**, four tiles:
   ~~„Spolu za kávu" (`fmtEur`)~~ **„Ušetrené oproti e-shopu" (UC-MS-007)**, „Objednávky"
   („N z M" + „ani jedna vynechaná" when N = M, else „od prvej objednávky"), „Balíčky kávy"
   (M3 + „v prepočte na 250 g"), „Priemerná objednávka" (`fmtEur` + „{kg} na objednávku").
2. The footnote explains what counts, that sums exclude the Packeta fee, **what the saving
   is (UC-MS-007 item 4)** and what a pack is.
3. With Packeta orders, one sentence: „Packeta: {n} × {fee} = {sum} navyše, …" when every
   fee was the same, else „Packeta: {sum} navyše (v {n} objednávkach), …".
4. Below: „História objednávok" and module 18's history list, unchanged (the session's
   markup and state, passed through the component's default slot).
5. No counted order, still loading, or a failed read: NO card — the history alone (a
   failed read adds a slim banner with „Skúsiť znova"). The history never waits for the
   statistics.

## UC-MS-004 — Moje kávy

1. „Najčastejšie objednávané" (by weight): the top five coffees — rank, name, kg, a bar
   relative to the first, the type chip, „≈ N × 250 g · v N objednávkach", module 22's
   merge note where there is one.
2. Under the list: „Zatiaľ je to celý zoznam – …" when fewer than five, or the tie note
   when coffees just outside the list weigh the same as the fifth.
3. Tiles: the number of distinct coffees; „Pražiareň" (one name + „všetkých {kg}", or one
   row per roastery).
4. „Čo pijem": one row per type — share, kg, bar.
5. „Z obľúbených káv ostatných" (M4): „Ochutnané N z M", a type switch when more than one
   type is ranked, the circle's list (rank, name, „podiel {share}", „ochutnané" / „ešte
   nie") and a link to `/top-kav`. Nothing here states an amount about the circle.

## UC-MS-005 — V čase

1. „Káva v každej objednávke" — one bar per counted round of the selected year (a year
   switch when the series spans more than one; the newest year opens). A skipped round is
   a stub. Every bar is a button with an `aria-label` („Mar 2026: 2 kg" / „Feb 2026: bez
   objednávky").
2. The selected bar (default: the newest ORDERED one) shows its detail: the round's name
   and „{kg} · {packs} · {EUR}", or „Bez objednávky." — „… prvá objednávka je až z {date}."
   for a round before the friend's first order.
3. Tiles: „Séria bez prestávky" (the longest run; „, stále trvá" when it reaches the newest
   round) and „Najväčšia objednávka".
4. „Odhad šálok": „≈ N šálok z {kg}, pri ~~18~~ {dose} g kávy na šálku" + the text button „Zmeniť
   gramáž" (UC-MS-006).

## UC-MS-006 — The friend's own dose per cup (M9)

1. **Store.** `friends.cup_grams INTEGER`, nullable, no default, no back-fill (ALTER only). NULL
   means „never chosen" and reads as the default. The default (18 g) lives ONLY in
   `frontend/src/lib/my-stats.js DEFAULT_CUP_GRAMS`: changing that line moves everybody who
   never touched the setting and nobody who did.
2. **Write.** The friend's own `PATCH /api/friends/:id/profile` is the ONE writer (identity as
   that route already has it). `cup_grams` absent ⇒ untouched; `null` ⇒ back to the default; a
   whole NUMBER 5–30 ⇒ written; anything else (a numeric string, a float, a boolean, an array,
   an object, out of range) ⇒ 400 `{ error: 'Gramáž na jednu šálku musí byť celé číslo od 5 do
   30 g', field: 'cup_grams' }`, validated before ANY write of that request. The admin PATCH
   does not write it; no guest or admin surface reads it.
3. **Read.** It rides the friend object (`GET /:id/profile` and the PATCH answer). The stats
   payload carries NO dose — the ~~15-key~~ key set is unchanged by it (16 keys since M10) — so the card takes it as a PROP from
   the session's hydrated friend and recomputes on save with no second stats request.
4. **Profile.** A row „Káva na jednu šálku" after Packeta, before the password fold: a
   `NeoStepper` (floor 5, ceiling 30, both JS-guarded) + „g kávy", help „Podľa tejto gramáže sa
   počíta odhad šálok v časti „Moje objednávky". Voliteľné.". It opens on the stored dose, or 18.
   DELTA rule: the key is sent only when the value differs from the one the modal opened with,
   so saving another field never turns „never chosen" into a stored 18.
5. **Card.** „Zmeniť gramáž" opens the profile modal (a click — not a self-raising overlay, so
   18 §UC-PI-015's mount/term counts are unchanged) and scrolls the row into view.
6. **A dose-only save needs no phone** (PO bug report on staging, 2026-11-14 — MS-T7a). „Mobil *"
   is required by 18 §UC-PI-015 row 3, which kept „Uložiť" disabled for every friend with no
   phone on file (44 of 87 active on production) — so the OPTIONAL dose could not be saved by
   half the circle. The ONE exception: when the dose is the only thing that differs from the
   values the modal opened with (name, Mobil, E-mail, Packeta and the WhatsApp box all
   unchanged), „Uložiť" is enabled with Mobil still blank and the PATCH is `{ name, cup_grams }`
   — no `phone` key, so the server's blank-phone 400 (which fires only on a PRESENT key) does
   not apply and no backend change exists. Any other edit beside it makes Mobil required
   again. `FriendPortalSession.vue profileCanSave` is the ONE answer; the button's `disabled`
   and `saveProfile()`'s JS guard both read it.

## UC-MS-007 — „Ušetrené oproti e-shopu" and the money in the hero (M10)

1. **Hero.** One row, `.ms-hero-row`: the weight (`data-testid="stats-kg"`, unchanged), a
   decorative „/" (`aria-hidden`), then the total money (`data-testid="stats-total"` — the
   testid MOVED here from the old tile): the number and „EUR" as two spans, `fmtEur` with
   its unit split off, so it is still `total`, two decimals. Caption: „kávy a suma za ňu
   spolu v uzavretých objednávkach". The money is the smaller of the two figures (the weight
   stays the hero); the slash rides with the WEIGHT group, so when the row has to wrap, the
   money goes to the second line whole and no line starts with a slash.
2. **Width.** One line down to 320 px for ordinary figures (measured: „25.15 kg / 940.63
   EUR", the largest real friend, ends 1 px inside the card at 320 px). A five-digit weight
   AND a five-digit sum wrap after the slash; nothing overflows at any width.
3. **Tile.** Top-left, pink (`.tint`), `data-testid="stats-saving"`: label „Ušetrené oproti
   e-shopu" („e-shopu" never breaks at its hyphen), value `fmtEur(eshopSaving(goriffee_total))`,
   sub-line „pri káve Goriffee". A friend with no Goriffee coffee reads „0.00 EUR" — the
   tile is never hidden, the grid stays 2 × 2. The other three tiles are unchanged.
4. **Footnote**, one added sentence: ~~„Úspora je rozdiel oproti e-shopu, kde je káva Goriffee
   o {ESHOP_MARKUP_PCT} % drahšia – káva Robo sa do nej neráta."~~ ~~„Úspora je rozdiel oproti
   cene v e-shope: káva Goriffee je tu o {ESHOP_DISCOUNT_PCT} % lacnejšia – káva Robo sa do nej
   neráta." (PO draft, MS-T9a)~~ „Úspora je rozdiel oproti cene v e-shope: káva Goriffee je tu
   o {ESHOP_DISCOUNT_PCT} % lacnejšia." (MS-T9b, PO 2026-11-15: „Odstráň ešte túto vetu… – káva
   Robo sa do nej neráta" — COPY only: Robo is still outside the base, and the tile's sub-line
   „pri káve Goriffee" is now the one place the card says so).
5. **What it is not.** Not a price lookup — no e-shop price is stored or fetched; it is the
   PO's flat rule over what the friend paid. Not a comparison between friends (M6 holds).
   Not a ledger figure. The percentage is one constant in the display lib; the server
   publishes only the base, so changing the percentage never needs a deploy of the API. ~~The
   „discount" reading of M10 would be a formula change in the same function.~~ It WAS exactly
   that (MS-T9a, 2026-11-15): one function, one constant renamed, no payload change.
5a. **The formula, spelled out.** e-shop price = paid ÷ (1 − 0.30); saving = e-shop price −
   paid = paid × 30 / 70. ⚠ NOT „30 % of paid": a 30 % discount off the HIGHER price is
   42.86 % of the LOWER one. `eshopSaving(70)` = 30 is the round case that shows it.
6. Copy is a PO draft („Ušetrené oproti e-shopu", „pri káve Goriffee", the caption, the
   footnote sentence).

## States shared by tabs 2 and 3

Loading „Načítavam štatistiky…"; failed „Štatistiky sa nepodarilo načítať." + „Skúsiť
znova"; no counted order „Štatistiky sa zobrazia po prvej uzavretej objednávke kávy.".

## Copy rules

Impersonal vy-form; never „kolo" / „cyklus" (friend vocabulary: „objednávka"); „uzavreté",
never „uzamknuté". Coffee, roastery, type and round names are catalogue/admin text and
render inside `data-user-copy`.

## Existing pins this module moves (grep `e2e/` — do not trust this list)

- `portal-menu.spec.js`, `portal-history.spec.js`, `portal-vocabulary.spec.js`,
  `portal-fidelity.spec.js` — the history row's sub-line (UC-MS-001 item 2) and the
  drawer's `.badge` counts (a second `acc` badge).
- `api-security.spec.js` — the new friend-identity route.
- `top-coffees.spec.js` — unchanged behaviour behind the extracted loader.

## Tasks

- MS-T1 the pure helper + §1 tests · MS-T2 the route + §2 tests · MS-T3 the view, the
  session wiring, the drawer row · MS-T4 UI e2e + the moved pins · MS-T5 docs.
- MS-T7a the dose-only save without a phone (UC-MS-006 item 6)
- MS-T9 „Ušetrené oproti e-shopu" + the money in the hero (UC-MS-007): `goriffee_total`
  (helper + the route's `oi.price`), ~~`ESHOP_MARKUP_PCT`~~ / `eshopSaving`, the card, §1/§2/§3b
  tests + the 320 px one-line pin.
- MS-T9b the footnote loses „– káva Robo sa do nej neráta" (PO 2026-11-15); copy only
- MS-T10 the two „Nové" badges end by date (UC-MS-001 item 2, PO 2026-11-15):
  `NEW_BADGES_LAST_DAY` + `newBadgesLive()` in `lib/features.js`, the e2e helper's mirror,
  two tests in `portal-menu.spec.js`
- MS-T9a the saving formula corrected to the 30 % DISCOUNT reading (M10, PO 2026-11-15):
  `ESHOP_DISCOUNT_PCT`, `paid × 30 / 70`, the footnote sentence, the §1/§3b pins.
- MS-T7 the dose per cup (UC-MS-006): column, parser, the profile PATCH, the stepper row, the
  card's prop + „Zmeniť gramáž", §1/§2/§3e tests, `portal-profile-modal`'s `.field-help` count 6 → 7.

## Verification

`e2e/tests/my-stats.spec.js`: §1 pure homes (helper, display lib, plural forms, source
pins on the route and the router), §2 the route (identity, 404s, an empty friend, a live
order that counts only once its round is closed), §3 the view (drawer row, tabs, every
figure on mocked payloads, states, the real route on the real page, 320 px / 390 px, the
vocabulary sweep).
