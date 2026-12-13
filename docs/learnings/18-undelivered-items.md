# 18 — Undelivered order lines („Nedodané")

PO 2026-12-13. The roastery did not send part of the December order. The admin had no
way to pack the REST of a bag and close it: a bag is „zabalené" only once every line
is ticked, and a coffee that never arrived cannot be ticked. This is the first slice
of that workflow.

## PO decisions (2026-12-13)

1. Money for an undelivered line goes back to the friend's **bank account**, not into
   a credit.
2. When only part of a coffee arrived, the admin decides **by hand** who goes without.
3. The December round is re-inventoried with this function.
4. Built now; ~~„Dodám neskôr" … LATER slice~~ → built the same day (below). The
   friend's own complaint („reklamácia") is still a later slice — see „Not built".
5. (second message, same day) The friend and the guest must SEE what happened —
   never an order that just got shorter; „Dodám neskôr" is wanted; so is the case of
   the ORIGINAL amount paid after a line was taken. An emptied Packeta order needs
   nothing: the admin cancels the whole order.

## The model — and why the line LEAVES the item table

`helpers/undelivered.js` is the ONE home and the only writer of `undelivered_items`.

Taking a line (or part of its quantity) REDUCES the `order_items` /
`guest_order_items` row — deletes it when nothing is left — and records the taken
quantity in `undelivered_items` (`cycle_id`, exactly one of `order_id` /
`guest_order_id`, `product_id`, `variant`, `quantity`, `price` = the line's UNIT
snapshot, `amount`, `note`, `item_packed`, `refund_due`, `refunded_at`).

The alternative — a status column on the item rows — was rejected: every existing
reader of the item tables (totals, kilos, the discount tiers, „Top 5 káv", „Moja káva
v číslach", the labels, the packing gate, stock, rewards) would have needed a filter,
and one forgotten filter is a wrong invoice or a wrong ranking. With the quantity
gone from the item table, all of them are right without knowing this module exists.

`total` is recomputed the way the submit computes it: `roundMoney(Σ price × quantity)`
over the rows that are left — snapshot prices. A guest's `total` stays product-only
(the Packeta fee is its own column and is NOT touched).

Only `locked` / `completed` rounds: in an `open` round the friend still edits the
order and would simply re-add the line (409 `cycle_open`).

## Money

**Friend.** `transactions` gets rows from exactly two places here:
- `repriceCharge(orderId, 'Nedodané')` — the line was taken from an already PACKED
  order, whose charge was posted at the old total; the difference is posted back.
  (`repriceCharge` gained a `note` parameter; its Packeta caller keeps the default.)
  An unpacked order needs no row: it is charged the new total when it is packed.
- `settleRefund()` — the friend had PAID (`refund_due = 1` is set at take time from
  `orders.paid`). Owed = the unsent refund-due records, capped by what the order is
  really over-paid by (`paid_amount − orderLedgerAmount`), and 0 while „Zaplatené" is
  un-ticked. The settle posts ONE `adjustment` row (−owed, „Vrátené na účet: nedodané
  (…)") AND lowers `orders.paid_amount` by the same amount — without the second half a
  later un-tick of „Zaplatené" would reverse the ORIGINAL payment and the balance
  would drift by the refund (pinned: §3 „un-ticking after the refund").
  `transactions.type` has a CHECK (`payment|charge|adjustment`), so the refund is an
  `adjustment`; a new type would have meant recreating the table.

**Guest.** No balance, no ledger: the record's `refund_due` / `refunded_at` are the
whole story. A whole-order cancel keeps using the shipped `POST /guest-orders/:id/cancel`
+ `/unpaid` queue; the two are not merged.

A record is undoable (`DELETE /api/undelivered/:id`) until its refund was sent (409
`refunded`). A line returning to a PACKED bag comes back ticked — a packed bag has
every line ticked by definition.

## „Dodám neskôr" — late, not cancelled

`order_items.deferred` / `guest_order_items.deferred` (ALTERs; the guest CREATE names
it too). `markLater()` writes **`packed = 1, deferred = 1`** on the line — and SPLITS
the row when only part of the quantity is late (the late pieces go to a second row of
the same product / variant / price, merged into an existing late row if there is one).

Why „ticked + flagged" and not a third state: the packing gate
(`packingItemStats`), the guest stage derivation, the hand-over gates and the board's
counters all read `packed`. A late line that is ticked is already „resolved" for every
one of them — the bag packs, is charged in FULL (the coffee is still owed and still
paid for) and can be handed over — and nothing but the screens needs to know the
flag. The total, the kilos and the statistics are untouched: it is still an ordered
line.

- The packing tap on a late line is refused in BOTH item routes (409 `deferred`) —
  un-ticking it would leave a flagged, unticked row. The board's row has a JS guard too.
- `resolveLater()` („Dodané") clears the flag and folds the row back into its ticked
  sibling when the split left one.
- „It will not come after all" is the ordinary `markUndelivered` on the late row; the
  record keeps `item_deferred`, so the undo returns the line LATE.
- The label prints „(dodám neskôr)" after such a line (`labelItems` adds `deferred`
  ONLY when set, so an ordinary label's item shape is unchanged).

## The ORIGINAL amount paid after the line was taken

The record says `refund_due = 0` (unpaid at take time); the admin's „Zaplatené" tick
then posts the NEW total — the app cannot know that more money arrived.
`claimOverpaid(recordId)` (`POST /api/undelivered/:id/overpaid`, offered on the record
row once the order is paid): a friend gets a second `payment` row for the line's amount
and `paid_amount` raised by it, the record becomes refund-due, and from there it is
the ordinary refund. A guest: the flag only. One-way on purpose — a mistaken claim is
corrected with a manual adjustment, not a second button.

## What the party is told

`orderIssues({ orderId | guestOrderId })` → `{ later: [...], undelivered: [...] }`,
published as a TOP-LEVEL `issues` key by `GET /orders/cycle/:c/friend/:f` and by the
guest status payload. Deliberately small: product name, purpose, variant(+label),
quantity, and for an undelivered line `amount` + `refund` = `none` (was unpaid — the
amount to pay is simply lower) / `due` / `done`. No admin note, no ids.

`components/OrderIssues.vue` is the ONE renderer (props `issues`, `tone` `vy|ty`):
the locked own-order card and „Moje objednávky" (vy-form), the guest status page
(ty-form). It renders nothing when both lists are empty, so callers mount it
unconditionally. Rows are `div`s — shipped specs count `li` in the items card.

## A bag with nothing left

An own order whose every line was taken (and no colleague bag travels with it), or a
Packeta guest with no line left, is not a bag: `GET /cycles/:id/distribution` drops it
(so every counter derived from the list is right) and `GET /cycles/:id/labels` prints
no sticker for it. The order ROW stays (`submitted`, `total` 0) — it is what the
records hang on, and the undo brings the bag back. The „Nedodané" page is where such
an order is still visible.

## Surfaces

- `routes/undelivered.js` — admin-only mount `/api/undelivered` (`GET /cycle/:id`,
  `POST /`, `POST /refund`, `DELETE /:id`, `POST /later`, `POST /later/delivered`,
  `POST /:id/overpaid`), all seven in `ADMIN_ENDPOINTS`.
- `AdminUndelivered.vue` at `/admin/cycle/:id/undelivered` — „Vrátiť peniaze na
  účet", „Čo nedorazilo" (by coffee + pack size: a number per person, or „nedorazilo
  nič — vyplniť všetkým"), „Nedodané položky" (undo).
- `Distribution.vue` — header button „Nedodané", a per-line „Nedodané" button, and a
  red „Nedodané" block on the party's row (printed too). It re-fetches after a write.

## Not built

- No MESSAGE is sent (WhatsApp / e-mail) — the party sees it on their order only.
- The HOST's „Kolegovia" panel does not show a colleague's late / undelivered lines.
- A cross-round „Dlhujem dodať" list: the late lines are listed per round only.
- The friend's own complaint after delivery.
- An emptied Packeta order keeps its `delivery_fee` (PO: the admin cancels the whole
  order instead).

## Tests

`e2e/tests/undelivered-items.spec.js` (26). Mutation proof: removing the
`repriceCharge` call in `markFriendItem` reds §4.
