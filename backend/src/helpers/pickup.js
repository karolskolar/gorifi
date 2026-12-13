import db from '../db/schema.js';
import { bindValue } from './bind-value.js';
import { repriceCharge } from './packing.js';

// ⚠ THE ONE HOME for "where does this party pick up, and where is that stored".
//
// PO decision, 2026-09-03: the admin must be able to set a pickup point for EVERY
// party on the orders tab, "za každých okolností". The reported hole was a host who
// ordered nothing themselves while their unregistered colleague did — they are still
// the pickup party (they collect the bags) but they have NO `orders` row, so there
// was literally no column to write.
//
// So a party's pickup has TWO possible stores, and this module is the only place that
// chooses between them:
//
//   1. `orders` (the friend's own row for this cycle) — ANY status, draft included.
//   2. `guest_order_links` (their share link for this cycle) — the fallback used
//      when there is no `orders` row at all. One row per (host, cycle), and it always
//      exists whenever guest bags do (`guest_orders.link_id` points at it).
//
// ⚠ WHY THE CHOICE MUST LIVE IN ONE PLACE, and not per surface. The admin orders tab
// lists a party when they have an order OR guest bags; the Distribution sheet builds
// its synthetic rows from `o.status = 'submitted'`, so a host sitting on a DRAFT own
// order lands in its no-own-order branch. Two surfaces, two different notions of
// "has an own order" — and a per-surface choice of store would have had the same
// party's pickup written to `orders` on one screen and to the link on the other, each
// screen then reading back its own half. `pickupTargetFor()` answers "does an
// `orders` row exist", which is a fact about the database and not about the caller.
//
// ⚠ PLACE vs PERSON (PO 2026-12-12, learnings 06 §collectors). A `pickup_locations`
// row is a PLACE (`kind = 'place'`, „Neškôlka") or a PERSON who takes other friends'
// bags over (`kind = 'person'`, „Janči"). A party's pickup therefore has THREE
// columns, on both stores:
//
//   pickup_collector_id   WHO takes the bag over (a person row) — NULL when the
//                         party collects it themselves;
//   pickup_location_id    the PLACE the bag goes to — the party's own choice, or,
//                         with a collector, the place of the collector's whole
//                         BUNDLE (inherited from the collector's own order, or
//                         assigned by the admin; NULL while nobody has said);
//   pickup_location_note  the free-text „Iné" — never beside a collector.
//
// ⚠ A BUNDLE HAS ONE PLACE. Every write of a bundle's place goes to ALL the rows of
// that (cycle, collector) at once — the collector carries the bags to one spot, so a
// bundle split over two places would be a packing sheet that cannot be true. The
// place is MATERIALISED on each row (not resolved at read time) so that every reader
// of `pickup_location_id` — the board, the labels, the WhatsApp segments — keeps
// reading one column and none of them can disagree about where a bag is.
//
// ⚠ NOTHING HERE TOUCHES MONEY except the two Packeta clearances below — the friend
// one in `applyPickup` and the guest one in `applyGuestDelivery` (GP-T5) — which are
// explicitly asked for and provably ledger-neutral.

/**
 * The row a party's pickup is stored on, or null when there is nowhere to put one
 * (a friend who neither ordered nor ever shared a link — such a party is not even
 * listed on the orders tab).
 */
export function pickupTargetFor(cycleId, friendId) {
  // ⚠ NO status filter. A draft has an `orders` row, and that row is where its
  // pickup belongs — see the two-surfaces note above.
  const order = db.prepare('SELECT * FROM orders WHERE cycle_id = ? AND friend_id = ?').get(cycleId, friendId);
  if (order) return { kind: 'order', row: order };

  const link = db.prepare('SELECT * FROM guest_order_links WHERE cycle_id = ? AND host_friend_id = ?').get(cycleId, friendId);
  if (link) return { kind: 'guest_link', row: link };

  return null;
}

/**
 * Is this pickup point referenced by ANY party's pickup, in either store?
 *
 * ⚠ FUP-T23 — THE SAME TWO-STORE RULE AS `pickupTargetFor()`, ASKED THE OTHER WAY
 * ROUND, and it belongs here for exactly the reason that one does.
 * `DELETE /api/pickup-locations/:id` used to guard itself with a hand-written
 * `SELECT COUNT(*) FROM orders WHERE pickup_location_id = ?` — `orders` ONLY. A host
 * with no own order keeps their pickup on `guest_order_links`, so their reference was
 * invisible to that count and the row was really deleted: the party's pickup point
 * silently became a dangling id. Data loss, reached through the public API alone
 * (found by DP-T2 while it was building a dangling-label fixture).
 *
 * The fix is not a second `COUNT` at the call site — that would be a THIRD statement
 * of "where does a party's pickup live", and it would drift the next time the rule
 * moves (module 20 adds guest Packeta). Callers ask this module; this module answers.
 *
 * ⚠ DELIBERATELY BROADER THAN `pickupTargetFor()`: it counts a reference in EITHER
 * table, not only in the one that is effective today. A friend with an `orders` row
 * can also carry a stale `guest_order_links.pickup_location_id` that would become the
 * effective store the moment the order row went away — and a delete guard that is
 * wrong in the conservative direction only keeps a row nobody can see any more, while
 * being wrong the other way destroys a reference that is live.
 */
export function pickupLocationInUse(rawId) {
  const id = bindValue(rawId);
  // Fail CLOSED (the `helpers/stock.js` NaN rule): an id this module cannot bind is
  // an id whose references it cannot count, and the safe answer for a DELETE guard is
  // "in use". The route resolves the row first, so this is a backstop, not a path.
  if (id === undefined) return true;

  const row = db.prepare(`
    SELECT (SELECT COUNT(*) FROM orders             WHERE pickup_location_id = ?)
         + (SELECT COUNT(*) FROM guest_order_links  WHERE pickup_location_id = ?)
         -- A PERSON row is referenced through the collector column (PO 2026-12-12).
         + (SELECT COUNT(*) FROM orders             WHERE pickup_collector_id = ?)
         + (SELECT COUNT(*) FROM guest_order_links  WHERE pickup_collector_id = ?) AS count
  `).get(id, id, id, id);

  return (row?.count || 0) > 0;
}

/** An active pickup location by id, or null — including for an unbindable id. */
export function activeLocation(rawId) {
  // ⚠ FUP-T15: the caller's presence test stays on the RAW value, so a
  // present-but-unbindable id still enters this lookup and is refused by the route's
  // own 400 rather than being silently treated as absent.
  const id = bindValue(rawId);
  if (id === undefined) return null;
  // ⚠ A PLACE only (PO 2026-12-12): a person row is chosen through
  // `activeCollector()` and stored in its own column, so a stale client that still
  // sends a person's id as a location is refused by the caller's own 400.
  return db.prepare("SELECT * FROM pickup_locations WHERE id = ? AND active = 1 AND COALESCE(kind, 'place') = 'place'").get(id) || null;
}

/**
 * An active PERSON row (a collector) by id, or null — including for an unbindable
 * id. The collector twin of `activeLocation()`: the same narrow „is it choosable?"
 * question, failing to `null` so the caller's own 400 answers.
 */
export function activeCollector(rawId) {
  const id = bindValue(rawId);
  if (id === undefined) return null;
  return db.prepare("SELECT * FROM pickup_locations WHERE kind = 'person' AND active = 1 AND id = ?").get(id) || null;
}

/**
 * The place a collector's bundle goes to in one cycle, or null while nobody has
 * said. Two sources, in this order:
 *
 *   1. the collector's OWN pickup — the party of the friend the person row is linked
 *      to (`pickup_locations.friend_id`), read through `pickupTargetFor()` like every
 *      other party's. „Ak si Janči vykliká Domček, zdedia ho aj objednávky, ktoré si
 *      vybrali jeho" (PO 2026-12-12);
 *   2. a place already assigned to the bundle (the admin set it on a follower) — so
 *      a friend who joins the bundle later lands where the rest of it already is.
 */
export function collectorPlace(cycleId, collectorId) {
  const person = db.prepare("SELECT friend_id FROM pickup_locations WHERE id = ? AND kind = 'person'").get(collectorId);
  if (!person) return null;

  if (person.friend_id) {
    const own = pickupTargetFor(cycleId, person.friend_id);
    if (own && own.row.pickup_location_id) return own.row.pickup_location_id;
  }

  const assigned = db.prepare(`
    SELECT pickup_location_id FROM orders
     WHERE cycle_id = ? AND pickup_collector_id = ? AND pickup_location_id IS NOT NULL
     UNION ALL
    SELECT pickup_location_id FROM guest_order_links
     WHERE cycle_id = ? AND pickup_collector_id = ? AND pickup_location_id IS NOT NULL
     LIMIT 1
  `).get(cycleId, collectorId, cycleId, collectorId);
  return assigned ? assigned.pickup_location_id : null;
}

// Write ONE place onto every row of a (cycle, collector) bundle, in both stores.
// `onlyEmpty` fills the rows that have no place yet and leaves an assigned one alone.
function setBundlePlace(cycleId, collectorId, locationId, { onlyEmpty = false } = {}) {
  const guard = onlyEmpty ? ' AND pickup_location_id IS NULL' : '';
  const a = db.prepare(`UPDATE orders SET pickup_location_id = ? WHERE cycle_id = ? AND pickup_collector_id = ?${guard}`)
    .run(locationId, cycleId, collectorId);
  const b = db.prepare(`UPDATE guest_order_links SET pickup_location_id = ? WHERE cycle_id = ? AND pickup_collector_id = ?${guard}`)
    .run(locationId, cycleId, collectorId);
  return (a.changes || 0) + (b.changes || 0);
}

/**
 * A friend just chose (or was given) a PLACE for their own pickup. If that friend is
 * a collector — a person row is linked to them — everyone who named them follows.
 * Called by BOTH writers of a party's place (`POST …/submit` and `applyPickup`).
 * Returns the number of follower rows written.
 */
export function propagateOwnPlace(cycleId, friendId, locationId) {
  if (!locationId) return 0;
  const persons = db.prepare("SELECT id FROM pickup_locations WHERE kind = 'person' AND friend_id = ?").all(friendId);
  let changed = 0;
  for (const person of persons) changed += setBundlePlace(cycleId, person.id, locationId);
  return changed;
}

/**
 * Fill the still-empty places of a collector's bundles from `collectorPlace()`, in
 * every round that is not finished. Run when a row BECOMES a person or its friend
 * link changes — the two moments at which an inheritance source can appear without
 * any party writing a pickup. ⚠ `completed` rounds are left exactly as they were:
 * re-filing a handed-out round under another place would move history.
 */
export function syncCollector(collectorId) {
  const cycles = db.prepare("SELECT id FROM order_cycles WHERE status IN ('open', 'locked')").all();
  let changed = 0;
  for (const cycle of cycles) {
    const place = collectorPlace(cycle.id, collectorId);
    if (place) changed += setBundlePlace(cycle.id, collectorId, place, { onlyEmpty: true });
  }
  return changed;
}

/**
 * Re-classify a pickup row as a PLACE or a PERSON, moving every party that points at
 * it into the column its new kind is stored in. One transaction.
 *
 * → 'person': a party that had it as their place now has it as their COLLECTOR, with
 *   no place yet. ⚠ That changes nothing on any screen by itself: `delivery.js` files
 *   a collector-borne bag with no place under the collector's own row (`loc<id>`,
 *   named after the person) — the group it was in a moment ago. Open/locked rounds
 *   then inherit a place where one is known (`syncCollector`).
 * → 'place': the exact inverse — followers get the row back as their place, and the
 *   friend link (meaningless on a place) is cleared.
 */
export function convertLocationKind(locationId, kind) {
  db.transaction(() => {
    if (kind === 'person') {
      for (const table of ['orders', 'guest_order_links']) {
        db.prepare(`UPDATE ${table} SET pickup_collector_id = ?, pickup_location_id = NULL WHERE pickup_location_id = ? AND pickup_collector_id IS NULL`)
          .run(locationId, locationId);
        // A bundle of ANOTHER collector that was parked at this row: it is no longer
        // a place, so that bundle has none again.
        db.prepare(`UPDATE ${table} SET pickup_location_id = NULL WHERE pickup_location_id = ?`).run(locationId);
      }
      db.prepare("UPDATE pickup_locations SET kind = 'person' WHERE id = ?").run(locationId);
      syncCollector(locationId);
    } else {
      for (const table of ['orders', 'guest_order_links']) {
        db.prepare(`UPDATE ${table} SET pickup_location_id = ?, pickup_collector_id = NULL WHERE pickup_collector_id = ?`)
          .run(locationId, locationId);
      }
      db.prepare("UPDATE pickup_locations SET kind = 'place', friend_id = NULL WHERE id = ?").run(locationId);
    }
  })();
}

/**
 * Write a party's pickup on the resolved target. `value` is exactly one of
 *
 *   { locationId }                 a PLACE. On a party WITH a collector this assigns
 *                                  the place to the collector's whole bundle and the
 *                                  collector stays (see the header: a bundle has one
 *                                  place) — unless `leaveCollector` is set, which
 *                                  takes THIS party out of the bundle;
 *   { note }                       the free-text „Iné" — clears place and collector;
 *   { collectorId }                a PERSON takes the bag over. The place becomes the
 *                                  bundle's (`collectorPlace()`), NULL while unknown.
 *
 * The route has already established which one was asked for and validated it.
 *
 * Returns `{ cleared_parcel, parcel_fee_removed, bundle_updated }` so the route can
 * report what else had to change — `bundle_updated` counts OTHER parties' rows that
 * followed (the caller's screen must refresh them).
 */
export function applyPickup(target, value) {
  const has = (key) => Object.prototype.hasOwnProperty.call(value, key);
  const row = target.row;
  const cycleId = row.cycle_id;
  const friendId = target.kind === 'guest_link' ? row.host_friend_id : row.friend_id;

  let locationId = null;
  let note = null;
  let collectorId = null;
  if (has('collectorId')) {
    collectorId = value.collectorId;
    locationId = collectorPlace(cycleId, collectorId);
  } else if (has('locationId')) {
    locationId = value.locationId;
    collectorId = value.leaveCollector ? null : (row.pickup_collector_id || null);
  } else {
    note = value.note;
  }

  let effects = { cleared_parcel: false, parcel_fee_removed: 0 };
  let bundleUpdated = 0;

  db.transaction(() => {
    if (target.kind === 'guest_link') {
      db.prepare('UPDATE guest_order_links SET pickup_location_id = ?, pickup_location_note = ?, pickup_collector_id = ? WHERE id = ?')
        .run(locationId, note, collectorId, row.id);
    } else {
      // ⚠ SWITCHING A PACKETA ORDER TO PERSONAL PICKUP (PO decision, 2026-09-03, an
      // explicit reversal of 2026-09-02's refusal — "chcem, aby … za každých okolností").
      //
      // `packeta_address` and the pickup columns are mutually exclusive by construction
      // (the submit route clears one when it writes the other), so an order left with a
      // parcel fee and no parcel address would claim a delivery charge for a delivery
      // nobody makes. Both parcel fields are therefore cleared with the switch.
      //
      // ~~⚠ AND IT IS LEDGER-NEUTRAL … Both legs use `total` ALONE; `delivery_fee` has
      // never entered `transactions` at all.~~ SUPERSEDED (PO 2026-10-01): both ledger
      // legs now post goods + fee (`helpers/packing.js orderLedgerAmount()`), so zeroing
      // the fee is a ledger event on a PACKED order: `repriceCharge()` posts the fee back
      // (one `charge` row, „Packeta zrušená") and the debt is goods-only again. The PAID
      // leg is left as posted — the friend did transfer the fee, so their balance now
      // shows it as a credit: the refund the admin owes, which is exactly why the
      // frontend still puts this case behind an inline confirm that names the amount.
      // An unpacked order (paid or not) needs no row: nothing was charged yet.
      const clearedParcel = !!row.packeta_address || (row.delivery_fee || 0) > 0;
      effects = { cleared_parcel: clearedParcel, parcel_fee_removed: clearedParcel ? (row.delivery_fee || 0) : 0 };

      db.prepare(`
        UPDATE orders
           SET pickup_location_id = ?, pickup_location_note = ?, pickup_collector_id = ?,
               packeta_address = NULL, delivery_fee = 0
         WHERE id = ?
      `).run(locationId, note, collectorId, row.id);
      if (clearedParcel) repriceCharge(row.id);
    }

    if (has('locationId')) {
      // The party stays in a bundle ⇒ the place is the bundle's, for everyone in it.
      // (`- 1`: the party's own row, written a moment ago, is a member too — and
      // `bundle_updated` counts the OTHER rows.)
      if (collectorId) bundleUpdated += Math.max(0, setBundlePlace(cycleId, collectorId, locationId) - 1);
      // The party IS a collector ⇒ everyone who named them follows.
      bundleUpdated += propagateOwnPlace(cycleId, friendId, locationId);
    }
  })();

  return { ...effects, bundle_updated: bundleUpdated };
}

/**
 * The admin's correction of a GUEST sub-order's delivery back to „cez {host}"
 * (GP-T5, 20 §UC-GP-009 / D5) — the guest mirror of `applyPickup`'s Packeta clearance
 * above, and it lives HERE for the reason this module exists: „where does this party
 * get its bag, and what does that cost" has one home.
 *
 * `value` is `{ method: 'via_host' }` — the ONLY method v1 accepts (PO: the admin
 * cannot SET a Packeta point for a guest; the guest's own edit URL is the recovery
 * path). The route has already refused every other body.
 *
 * Writes exactly TWO literal columns: `packeta_address = NULL, delivery_fee = 0`.
 * ⚠ It does NOT touch `delivery_fee_paid` — that snapshot has exactly TWO writers
 * (`softCancelGuestOrder` + the paid toggle, learnings 12 §6, source-pinned). On a PAID
 * row the snapshot the tick froze survives as a TRACE only: the switch SETTLES the fee
 * (the admin returns it by hand at the confirm — orchestrator decision 2026-09-23,
 * option (a), PENDING PO, learnings 12 §31), and `/unpaid` stops counting the snapshot
 * once `packeta_address` is NULL, so ~~a later cancel still refunds items + the fee~~ a
 * later cancel refunds the items only.
 * ⚠ No `transactions` row and nothing else — ledger-neutral by construction (guests
 * have no ledger at all). `pickupTargetFor()` stays host-keyed and untouched: a guest
 * is not a pickup party of the link; the via_host bag inherits the host's pickup.
 *
 * Returns `{ cleared_parcel, parcel_fee_removed }` exactly like `applyPickup`.
 */
export function applyGuestDelivery(guestOrder, value) {
  if (!value || value.method !== 'via_host') {
    throw new Error('applyGuestDelivery: only { method: "via_host" } is supported');
  }
  const clearedParcel = !!guestOrder.packeta_address || (guestOrder.delivery_fee || 0) > 0;
  const feeRemoved = clearedParcel ? (guestOrder.delivery_fee || 0) : 0;

  db.prepare('UPDATE guest_orders SET packeta_address = NULL, delivery_fee = 0 WHERE id = ?')
    .run(guestOrder.id);

  return { cleared_parcel: clearedParcel, parcel_fee_removed: feeRemoved };
}

/**
 * The effective pickup of a party, in the uniform shape both admin payloads publish.
 * Reads through the same target resolution as the write, so a screen can never show
 * one store while the picker writes the other.
 */
export function readPickup(cycleId, friendId) {
  const target = pickupTargetFor(cycleId, friendId);
  if (!target) {
    return {
      pickup_location_id: null, pickup_location_note: null, pickup_location_name: null,
      pickup_collector_id: null, pickup_collector_name: null,
    };
  }
  return pickupOf(target.row);
}

/** The same shape from a row already in hand (either store — the columns match). */
export function pickupOf(row) {
  const id = row.pickup_location_id || null;
  const location = id
    ? db.prepare('SELECT name FROM pickup_locations WHERE id = ?').get(id)
    : null;
  const collectorId = row.pickup_collector_id || null;
  const collector = collectorId
    ? db.prepare('SELECT name FROM pickup_locations WHERE id = ?').get(collectorId)
    : null;
  return {
    pickup_location_id: id,
    pickup_location_note: row.pickup_location_note || null,
    // ⚠ Looked up WITHOUT `active = 1`: a location soft-deleted after an order chose
    // it must still render its name, or the badge would go blank on a party whose
    // pickup is perfectly well defined (`DELETE /api/pickup-locations/:id`
    // deactivates rather than deletes once ~~an order~~ **anything** references it —
    // `pickupLocationInUse()` above, FUP-T23; it used to count `orders` alone).
    //
    // ⚠ THE SAME RULE HAS A SECOND HOME: `helpers/delivery.js` `locationRow()`
    // (DP-T1), which labels the distribution board's groups. Reuse was not clean —
    // that one answers a different shape — so the two copies must be changed
    // TOGETHER: drop the rule in one place only and the board's group title
    // disagrees with this badge for the same party.
    pickup_location_name: location ? location.name : null,
    // WHO takes the bag over (PO 2026-12-12) — a person row, named by the same
    // no-`active`-filter rule as the place above, and for the same reason.
    pickup_collector_id: collectorId,
    pickup_collector_name: collector ? collector.name : null,
  };
}

/**
 * Every host's link-stored pickup for one cycle, keyed by `host_friend_id` — for the
 * listing endpoints, which would otherwise run one query per placeholder row.
 */
export function linkPickupsByHost(cycleId) {
  const rows = db.prepare(`
    SELECT gl.host_friend_id, gl.pickup_location_id, gl.pickup_location_note, pl.name as pickup_location_name,
           gl.pickup_collector_id, pc.name as pickup_collector_name
      FROM guest_order_links gl
      LEFT JOIN pickup_locations pl ON pl.id = gl.pickup_location_id
      LEFT JOIN pickup_locations pc ON pc.id = gl.pickup_collector_id
     WHERE gl.cycle_id = ?
  `).all(cycleId);

  const map = new Map();
  for (const row of rows) {
    map.set(row.host_friend_id, {
      pickup_location_id: row.pickup_location_id || null,
      pickup_location_note: row.pickup_location_note || null,
      pickup_location_name: row.pickup_location_name || null,
      pickup_collector_id: row.pickup_collector_id || null,
      pickup_collector_name: row.pickup_collector_name || null,
    });
  }
  return map;
}
