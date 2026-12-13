// Undelivered order lines (PO 2026-12-13, learnings 18) — the ONE home.
//
// The roastery did not send a coffee. The admin takes the line — or part of its
// quantity — OUT of the order, packs the rest and, where the party had already paid,
// sends the difference back to their bank account.
//
// The model, and why it is this one:
//
//   • The taken quantity LEAVES the item table (`order_items` / `guest_order_items`:
//     the row's `quantity` is reduced, or the row deleted when nothing is left) and
//     is recorded in `undelivered_items`. So every existing reader — totals, kilos,
//     the discount tiers, „Top 5 káv", „Moja káva v číslach", the labels, the packing
//     gate — sees the order as it is REALLY delivered without knowing this module
//     exists. A status column on the item rows would have needed a filter in every
//     one of those homes, and one forgotten filter is a wrong invoice.
//   • `total` is recomputed exactly as the submit computes it: roundMoney(Σ price ×
//     quantity) over the rows that are left — snapshot prices, never today's catalogue.
//   • FRIEND money: a PACKED order's posted charge is re-priced (`repriceCharge`,
//     note „Nedodané"), an unpacked one is simply charged less when it is packed. If
//     the friend had PAID, they are now over-paid by the taken amount; `settleRefund`
//     posts ONE `adjustment` row (−amount, „Vrátené na účet: …") and lowers
//     `orders.paid_amount` by the same amount, so the balance nets to zero and a later
//     un-tick of „Zaplatené" reverses what the friend's money now really is.
//     (PO 2026-12-13: money goes back to the ACCOUNT, not into a credit.)
//   • GUEST money: guests have no balance and no ledger. The record carries
//     `refund_due` and the admin stamps `refunded_at` — nothing else is written.
//   • A record is undoable (`restoreUndelivered`) until its refund was sent.
//   • „DODÁM NESKÔR" is the other answer to a missing coffee: it is late, not
//     cancelled. The line STAYS in the item table and in the price; `markLater`
//     writes `packed = 1, deferred = 1` on it (splitting the row when only part of
//     the quantity is late). Ticked, so the packing gate, the hand-over gate and
//     every stage derivation already treat the bag as complete without knowing the
//     column; flagged, so the screens can say the line is still owed. `resolveLater`
//     clears the flag when the coffee is handed over; taking the line as undelivered
//     instead is the ordinary `markUndelivered` on that row.
//   • `claimOverpaid` — the party paid the ORIGINAL amount AFTER the line was taken
//     (the record says `refund_due = 0`, the „Zaplatené" tick posted the new, lower
//     total). The admin says so on the record: a friend gets a second `payment` row
//     for the difference (and `paid_amount` raised by it), and the record becomes
//     refund-due — from there it is the ordinary refund.
//
// Not a financial event by itself for a guest; for a friend the only ledger writers
// here are `repriceCharge` and `settleRefund`.
import db from '../db/schema.js';
import { roundMoney } from './pricing.js';
import { repriceCharge, postedAmount, orderLedgerAmount, hostOwnOrder } from './packing.js';
import { guestOrderStatus } from './guest-orders.js';

export const UNDELIVERED_NOTE_MAX = 160;

// Rounds in which a line may be taken: ordering is over, so the friend can no longer
// re-add what the admin removed. An OPEN round is edited by the friend themselves.
const MARKABLE_CYCLE_STATUSES = new Set(['locked', 'completed']);

const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });

function positiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function cleanNote(raw) {
  if (raw === undefined || raw === null) return { note: null };
  if (typeof raw !== 'string') return { error: true };
  const note = raw.trim();
  if (note.length > UNDELIVERED_NOTE_MAX) return { error: true };
  return { note: note || null };
}

function friendTotal(orderId) {
  const row = db.prepare('SELECT COALESCE(SUM(price * quantity), 0) AS total FROM order_items WHERE order_id = ?').get(orderId);
  return roundMoney(row.total);
}

function guestTotal(guestOrderId) {
  const row = db.prepare('SELECT COALESCE(SUM(price * quantity), 0) AS total FROM guest_order_items WHERE guest_order_id = ?').get(guestOrderId);
  return roundMoney(row.total);
}

function loadGuestOrder(guestOrderId) {
  return db.prepare(`
    SELECT gord.*, glink.host_friend_id, glink.cycle_id
      FROM guest_orders gord
      JOIN guest_order_links glink ON glink.id = gord.link_id
     WHERE gord.id = ?
  `).get(guestOrderId);
}

function cycleOf(cycleId) {
  return db.prepare('SELECT id, name, status FROM order_cycles WHERE id = ?').get(cycleId);
}

// Take `quantity` pieces of one item row out of its order.
//   kind      'friend' (an `order_items` row) | 'guest' (a `guest_order_items` row)
//   itemId    that row's id
//   quantity  1 … the row's quantity
export function markUndelivered({ kind, itemId, quantity, note: rawNote }) {
  if (kind !== 'friend' && kind !== 'guest') {
    return fail(400, 'Neplatný typ položky', { field: 'kind' });
  }
  const id = positiveInt(itemId);
  if (id === null) return fail(400, 'Neplatná položka', { field: 'item_id' });
  const qty = positiveInt(quantity);
  if (qty === null) return fail(400, 'Neplatný počet kusov', { field: 'quantity' });
  const { note, error: noteError } = cleanNote(rawNote);
  if (noteError) return fail(400, `Poznámka môže mať najviac ${UNDELIVERED_NOTE_MAX} znakov`, { field: 'note' });

  return kind === 'friend' ? markFriendItem(id, qty, note) : markGuestItem(id, qty, note);
}

function markFriendItem(itemId, qty, note) {
  const item = db.prepare('SELECT * FROM order_items WHERE id = ?').get(itemId);
  if (!item) return fail(404, 'Položka objednávky neexistuje');
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(item.order_id);
  if (!order || order.status !== 'submitted') {
    return fail(409, 'Nedodané sa dá označiť len na odoslanej objednávke', { reason: 'not_submitted' });
  }
  const cycle = cycleOf(order.cycle_id);
  if (!cycle || !MARKABLE_CYCLE_STATUSES.has(cycle.status)) {
    return fail(409, 'Nedodané položky sa označujú až po uzavretí objednávok', { reason: 'cycle_open' });
  }
  if (qty > item.quantity) {
    return fail(400, `Objednané sú len ${item.quantity} ks`, { field: 'quantity' });
  }

  const run = db.transaction(() => {
    if (qty === item.quantity) {
      db.prepare('DELETE FROM order_items WHERE id = ?').run(item.id);
    } else {
      db.prepare('UPDATE order_items SET quantity = quantity - ? WHERE id = ?').run(qty, item.id);
    }
    const inserted = db.prepare(`
      INSERT INTO undelivered_items
        (cycle_id, order_id, guest_order_id, product_id, variant, quantity, price, amount, note, item_packed, item_deferred, refund_due)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      order.cycle_id, order.id, item.product_id, item.variant, qty, item.price,
      roundMoney(item.price * qty), note, item.packed ? 1 : 0, item.deferred ? 1 : 0, order.paid ? 1 : 0
    );
    const total = friendTotal(order.id);
    db.prepare('UPDATE orders SET total = ? WHERE id = ?').run(total, order.id);
    // A packed order was already charged for the line — post the difference back.
    repriceCharge(order.id, 'Nedodané');
    return { id: inserted.lastInsertRowid, total };
  });
  const written = run();
  return { ok: true, record: recordById(written.id), total: written.total };
}

function markGuestItem(itemId, qty, note) {
  const item = db.prepare('SELECT * FROM guest_order_items WHERE id = ?').get(itemId);
  if (!item) return fail(404, 'Položka objednávky hosťa neexistuje');
  const sub = loadGuestOrder(item.guest_order_id);
  if (!sub) return fail(404, 'Objednávka hosťa neexistuje');
  if (guestOrderStatus(sub) === 'cancelled') {
    return fail(409, 'Objednávka hosťa je zrušená', { reason: 'cancelled' });
  }
  const cycle = cycleOf(sub.cycle_id);
  if (!cycle || !MARKABLE_CYCLE_STATUSES.has(cycle.status)) {
    return fail(409, 'Nedodané položky sa označujú až po uzavretí objednávok', { reason: 'cycle_open' });
  }
  if (qty > item.quantity) {
    return fail(400, `Objednané sú len ${item.quantity} ks`, { field: 'quantity' });
  }

  const run = db.transaction(() => {
    if (qty === item.quantity) {
      db.prepare('DELETE FROM guest_order_items WHERE id = ?').run(item.id);
    } else {
      db.prepare('UPDATE guest_order_items SET quantity = quantity - ? WHERE id = ?').run(qty, item.id);
    }
    const inserted = db.prepare(`
      INSERT INTO undelivered_items
        (cycle_id, order_id, guest_order_id, product_id, variant, quantity, price, amount, note, item_packed, item_deferred, refund_due)
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sub.cycle_id, sub.id, item.product_id, item.variant, qty, item.price,
      roundMoney(item.price * qty), note, item.packed ? 1 : 0, item.deferred ? 1 : 0, sub.paid ? 1 : 0
    );
    // Product-only, exactly like the guest submit: the Packeta fee is its own column.
    const total = guestTotal(sub.id);
    db.prepare('UPDATE guest_orders SET total = ? WHERE id = ?').run(total, sub.id);
    return { id: inserted.lastInsertRowid, total };
  });
  const written = run();
  return { ok: true, record: recordById(written.id), total: written.total };
}

// Put a taken line back. Refused once its money was sent back — the refund would
// have to be un-done first, and that is a bank transfer, not a click.
export function restoreUndelivered(recordId) {
  const id = positiveInt(recordId);
  if (id === null) return fail(404, 'Záznam neexistuje');
  const record = db.prepare('SELECT * FROM undelivered_items WHERE id = ?').get(id);
  if (!record) return fail(404, 'Záznam neexistuje');
  if (record.refunded_at) {
    return fail(409, 'Peniaze za túto položku už boli vrátené', { reason: 'refunded' });
  }

  if (record.order_id) {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(record.order_id);
    if (!order || order.status !== 'submitted') {
      return fail(409, 'Objednávka už neexistuje', { reason: 'not_submitted' });
    }
    const run = db.transaction(() => {
      // A packed bag has every line ticked by definition, so a line returning to
      // one comes back ticked; otherwise it comes back as it was taken.
      // …and a „dodám neskôr" line returns as one (ticked + flagged).
      const deferred = record.item_deferred ? 1 : 0;
      const packed = (order.packed || deferred) ? 1 : (record.item_packed ? 1 : 0);
      const same = db.prepare(`
        SELECT id FROM order_items
         WHERE order_id = ? AND product_id = ? AND variant = ? AND price = ?
           AND COALESCE(deferred, 0) = ?
      `).get(order.id, record.product_id, record.variant, record.price, deferred);
      if (same) {
        db.prepare('UPDATE order_items SET quantity = quantity + ? WHERE id = ?').run(record.quantity, same.id);
      } else {
        db.prepare(`
          INSERT INTO order_items (order_id, product_id, variant, quantity, price, packed, deferred)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(order.id, record.product_id, record.variant, record.quantity, record.price, packed, deferred);
      }
      db.prepare('DELETE FROM undelivered_items WHERE id = ?').run(record.id);
      const total = friendTotal(order.id);
      db.prepare('UPDATE orders SET total = ? WHERE id = ?').run(total, order.id);
      repriceCharge(order.id, 'Nedodané — vrátené do objednávky');
      return total;
    });
    return { ok: true, total: run() };
  }

  const sub = loadGuestOrder(record.guest_order_id);
  if (!sub || guestOrderStatus(sub) === 'cancelled') {
    return fail(409, 'Objednávka hosťa je zrušená alebo neexistuje', { reason: 'cancelled' });
  }
  const run = db.transaction(() => {
    const hostBag = sub.packeta_address ? null : hostOwnOrder(sub.host_friend_id, sub.cycle_id);
    const deferred = record.item_deferred ? 1 : 0;
    const packed = ((hostBag && hostBag.packed) || deferred) ? 1 : (record.item_packed ? 1 : 0);
    const same = db.prepare(`
      SELECT id FROM guest_order_items
       WHERE guest_order_id = ? AND product_id = ? AND variant = ? AND price = ?
         AND COALESCE(deferred, 0) = ?
    `).get(sub.id, record.product_id, record.variant, record.price, deferred);
    if (same) {
      db.prepare('UPDATE guest_order_items SET quantity = quantity + ? WHERE id = ?').run(record.quantity, same.id);
    } else {
      db.prepare(`
        INSERT INTO guest_order_items (guest_order_id, product_id, variant, quantity, price, packed, deferred)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(sub.id, record.product_id, record.variant, record.quantity, record.price, packed, deferred);
    }
    db.prepare('DELETE FROM undelivered_items WHERE id = ?').run(record.id);
    const total = guestTotal(sub.id);
    db.prepare('UPDATE guest_orders SET total = ? WHERE id = ?').run(total, sub.id);
    return total;
  });
  return { ok: true, total: run() };
}

// ---- „dodám neskôr" -----------------------------------------------------------

const ITEM_TABLES = {
  friend: { table: 'order_items', parent: 'order_id' },
  guest: { table: 'guest_order_items', parent: 'guest_order_id' },
};

// Resolve an item row + the round it belongs to, with the SAME guards as a take.
function loadMarkableItem(kind, itemId) {
  const { table } = ITEM_TABLES[kind];
  const item = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(itemId);
  if (!item) {
    return fail(404, kind === 'friend' ? 'Položka objednávky neexistuje' : 'Položka objednávky hosťa neexistuje');
  }
  let cycleId;
  if (kind === 'friend') {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(item.order_id);
    if (!order || order.status !== 'submitted') {
      return fail(409, 'Objednávka nie je odoslaná', { reason: 'not_submitted' });
    }
    cycleId = order.cycle_id;
  } else {
    const sub = loadGuestOrder(item.guest_order_id);
    if (!sub) return fail(404, 'Objednávka hosťa neexistuje');
    if (guestOrderStatus(sub) === 'cancelled') {
      return fail(409, 'Objednávka hosťa je zrušená', { reason: 'cancelled' });
    }
    cycleId = sub.cycle_id;
  }
  const cycle = cycleOf(cycleId);
  if (!cycle || !MARKABLE_CYCLE_STATUSES.has(cycle.status)) {
    return fail(409, 'Položky sa označujú až po uzavretí objednávok', { reason: 'cycle_open' });
  }
  return { ok: true, item };
}

// The coffee is late: `quantity` pieces of the line will be handed over later.
export function markLater({ kind, itemId, quantity }) {
  if (kind !== 'friend' && kind !== 'guest') {
    return fail(400, 'Neplatný typ položky', { field: 'kind' });
  }
  const id = positiveInt(itemId);
  if (id === null) return fail(400, 'Neplatná položka', { field: 'item_id' });
  const qty = positiveInt(quantity);
  if (qty === null) return fail(400, 'Neplatný počet kusov', { field: 'quantity' });

  const loaded = loadMarkableItem(kind, id);
  if (!loaded.ok) return loaded;
  const { item } = loaded;
  if (item.deferred) {
    return fail(409, 'Položka je už označená „dodám neskôr"', { reason: 'already_later' });
  }
  if (qty > item.quantity) {
    return fail(400, `Objednané sú len ${item.quantity} ks`, { field: 'quantity' });
  }

  const { table, parent } = ITEM_TABLES[kind];
  const run = db.transaction(() => {
    if (qty === item.quantity) {
      db.prepare(`UPDATE ${table} SET packed = 1, deferred = 1 WHERE id = ?`).run(item.id);
      return item.id;
    }
    // Only part of the line is late: split it, so the rest can still be ticked.
    db.prepare(`UPDATE ${table} SET quantity = quantity - ? WHERE id = ?`).run(qty, item.id);
    const late = db.prepare(`
      SELECT id FROM ${table}
       WHERE ${parent} = ? AND product_id = ? AND variant = ? AND price = ? AND deferred = 1
    `).get(item[parent], item.product_id, item.variant, item.price);
    if (late) {
      db.prepare(`UPDATE ${table} SET quantity = quantity + ? WHERE id = ?`).run(qty, late.id);
      return late.id;
    }
    return db.prepare(`
      INSERT INTO ${table} (${parent}, product_id, variant, quantity, price, packed, deferred)
      VALUES (?, ?, ?, ?, ?, 1, 1)
    `).run(item[parent], item.product_id, item.variant, qty, item.price).lastInsertRowid;
  });
  return { ok: true, item_id: Number(run()) };
}

// The late coffee was handed over: the line is an ordinary ticked line again.
export function resolveLater({ kind, itemId }) {
  if (kind !== 'friend' && kind !== 'guest') {
    return fail(400, 'Neplatný typ položky', { field: 'kind' });
  }
  const id = positiveInt(itemId);
  if (id === null) return fail(400, 'Neplatná položka', { field: 'item_id' });
  const { table, parent } = ITEM_TABLES[kind];
  const item = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
  if (!item) return fail(404, 'Položka neexistuje');
  if (!item.deferred) {
    return fail(409, 'Položka nie je označená „dodám neskôr"', { reason: 'not_later' });
  }
  const run = db.transaction(() => {
    // Undo the split where there is a ticked sibling to fold back into.
    const sibling = db.prepare(`
      SELECT id FROM ${table}
       WHERE ${parent} = ? AND product_id = ? AND variant = ? AND price = ?
         AND COALESCE(deferred, 0) = 0 AND packed = 1 AND id <> ?
    `).get(item[parent], item.product_id, item.variant, item.price, item.id);
    if (sibling) {
      db.prepare(`UPDATE ${table} SET quantity = quantity + ? WHERE id = ?`).run(item.quantity, sibling.id);
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(item.id);
      return sibling.id;
    }
    db.prepare(`UPDATE ${table} SET deferred = 0 WHERE id = ?`).run(item.id);
    return item.id;
  });
  return { ok: true, item_id: Number(run()) };
}

// ---- paid the ORIGINAL amount after the line was taken ------------------------

export function claimOverpaid(recordId) {
  const id = positiveInt(recordId);
  if (id === null) return fail(404, 'Záznam neexistuje');
  const record = db.prepare('SELECT * FROM undelivered_items WHERE id = ?').get(id);
  if (!record) return fail(404, 'Záznam neexistuje');
  if (record.refund_due) {
    return fail(409, 'Položka je už vedená na vrátenie', { reason: 'already_due' });
  }

  if (record.order_id) {
    const run = db.transaction(() => {
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(record.order_id);
      if (!order || !order.paid) return null;
      const cycle = cycleOf(order.cycle_id);
      db.prepare(`
        INSERT INTO transactions (friend_id, order_id, type, amount, note)
        VALUES (?, ?, 'payment', ?, ?)
      `).run(order.friend_id, order.id, record.amount, `${cycle ? cycle.name : 'Objednávka'} - preplatok (nedodané)`.slice(0, 160));
      db.prepare('UPDATE orders SET paid_amount = ? WHERE id = ?')
        .run(roundMoney(postedAmount(order.paid_amount, order) + record.amount), order.id);
      db.prepare('UPDATE undelivered_items SET refund_due = 1 WHERE id = ?').run(record.id);
      return true;
    });
    if (!run()) return fail(409, 'Objednávka nie je označená ako zaplatená', { reason: 'not_paid' });
    return { ok: true, record: recordById(record.id) };
  }

  const sub = loadGuestOrder(record.guest_order_id);
  if (!sub || !sub.paid || guestOrderStatus(sub) === 'cancelled') {
    return fail(409, 'Objednávka nie je označená ako zaplatená', { reason: 'not_paid' });
  }
  db.prepare('UPDATE undelivered_items SET refund_due = 1 WHERE id = ?').run(record.id);
  return { ok: true, record: recordById(record.id) };
}

// ---- refunds ------------------------------------------------------------------

// What a FRIEND's order is owed back: the still-unsent refund-due records, but never
// more than the order is really over-paid by (an un-ticked „Zaplatené" owes nothing).
function friendOwed(order) {
  if (!order || !order.paid) return 0;
  const pending = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS amount FROM undelivered_items
     WHERE order_id = ? AND refund_due = 1 AND refunded_at IS NULL
  `).get(order.id).amount;
  const overpaid = roundMoney(postedAmount(order.paid_amount, order) - orderLedgerAmount(order));
  return roundMoney(Math.max(0, Math.min(pending, overpaid)));
}

function guestOwed(sub) {
  if (!sub || !sub.paid || guestOrderStatus(sub) === 'cancelled') return 0;
  const pending = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS amount FROM undelivered_items
     WHERE guest_order_id = ? AND refund_due = 1 AND refunded_at IS NULL
  `).get(sub.id).amount;
  return roundMoney(Math.max(0, pending));
}

// The admin sent the money back.
//   { kind: 'friend', id: <orders.id> } | { kind: 'guest', id: <guest_orders.id> }
export function settleRefund({ kind, id: rawId }) {
  if (kind !== 'friend' && kind !== 'guest') {
    return fail(400, 'Neplatný typ', { field: 'kind' });
  }
  const id = positiveInt(rawId);
  if (id === null) return fail(400, 'Neplatná objednávka', { field: 'id' });

  if (kind === 'friend') {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!order) return fail(404, 'Objednávka neexistuje');
    const run = db.transaction(() => {
      const fresh = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
      const owed = friendOwed(fresh);
      if (!(owed > 0)) return null;
      const cycle = cycleOf(fresh.cycle_id);
      db.prepare(`
        INSERT INTO transactions (friend_id, order_id, type, amount, note)
        VALUES (?, ?, 'adjustment', ?, ?)
      `).run(fresh.friend_id, fresh.id, -owed, `Vrátené na účet: nedodané (${cycle ? cycle.name : 'objednávka'})`.slice(0, 160));
      db.prepare('UPDATE orders SET paid_amount = ? WHERE id = ?')
        .run(roundMoney(postedAmount(fresh.paid_amount, fresh) - owed), fresh.id);
      db.prepare(`
        UPDATE undelivered_items SET refunded_at = CURRENT_TIMESTAMP
         WHERE order_id = ? AND refund_due = 1 AND refunded_at IS NULL
      `).run(fresh.id);
      return owed;
    });
    const amount = run();
    if (amount === null) return fail(409, 'Nie je čo vrátiť', { reason: 'nothing_owed' });
    return { ok: true, amount };
  }

  const sub = loadGuestOrder(id);
  if (!sub) return fail(404, 'Objednávka hosťa neexistuje');
  const run = db.transaction(() => {
    const owed = guestOwed(loadGuestOrder(id));
    if (!(owed > 0)) return null;
    db.prepare(`
      UPDATE undelivered_items SET refunded_at = CURRENT_TIMESTAMP
       WHERE guest_order_id = ? AND refund_due = 1 AND refunded_at IS NULL
    `).run(id);
    return owed;
  });
  const amount = run();
  if (amount === null) return fail(409, 'Nie je čo vrátiť', { reason: 'nothing_owed' });
  return { ok: true, amount };
}

// ---- reads --------------------------------------------------------------------

const RECORD_SELECT = `
  SELECT u.id, u.cycle_id, u.order_id, u.guest_order_id, u.product_id, u.variant,
         u.quantity, u.price, u.amount, u.note, u.refund_due, u.refunded_at, u.created_at,
         p.name AS product_name, p.purpose, p.roastery, p.variant_label,
         f.name AS friend_name, o.paid AS order_paid,
         gord.guest_name, gord.paid AS guest_paid, hf.name AS host_name
    FROM undelivered_items u
    LEFT JOIN products p ON p.id = u.product_id
    LEFT JOIN orders o ON o.id = u.order_id
    LEFT JOIN friends f ON f.id = o.friend_id
    LEFT JOIN guest_orders gord ON gord.id = u.guest_order_id
    LEFT JOIN guest_order_links glink ON glink.id = gord.link_id
    LEFT JOIN friends hf ON hf.id = glink.host_friend_id
`;

function shapeRecord(row) {
  return {
    id: row.id,
    kind: row.order_id ? 'friend' : 'guest',
    order_id: row.order_id,
    guest_order_id: row.guest_order_id,
    product_id: row.product_id,
    product_name: row.product_name || 'Produkt',
    purpose: row.purpose || null,
    roastery: row.roastery || null,
    variant: row.variant,
    variant_label: row.variant_label || null,
    quantity: row.quantity,
    price: row.price,
    amount: row.amount,
    note: row.note,
    party: row.order_id ? row.friend_name : row.guest_name,
    via: row.order_id ? null : row.host_name,
    refund_due: row.refund_due ? 1 : 0,
    refunded_at: row.refunded_at,
    // „Zaplatené" on the order NOW — what `claimOverpaid` asks before it is offered.
    paid: (row.order_id ? row.order_paid : row.guest_paid) ? 1 : 0,
    created_at: row.created_at,
  };
}

function recordById(id) {
  const row = db.prepare(`${RECORD_SELECT} WHERE u.id = ?`).get(id);
  return row ? shapeRecord(row) : null;
}

export function cycleRecords(cycleId) {
  return db.prepare(`${RECORD_SELECT} WHERE u.cycle_id = ? ORDER BY u.created_at DESC, u.id DESC`)
    .all(cycleId).map(shapeRecord);
}

// The records of one round grouped by the order they were taken from — for the
// distribution board and the friend/guest surfaces.
export function cycleRecordsByOrder(cycleId) {
  const orders = new Map();
  const guests = new Map();
  for (const record of cycleRecords(cycleId)) {
    const [map, key] = record.kind === 'friend' ? [orders, record.order_id] : [guests, record.guest_order_id];
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(record);
  }
  return { orders, guests };
}

// Who is owed money back in this round.
export function cycleRefunds(cycleId) {
  const refunds = [];
  const friendOrders = db.prepare(`
    SELECT DISTINCT o.*, f.name AS friend_name
      FROM undelivered_items u
      JOIN orders o ON o.id = u.order_id
      JOIN friends f ON f.id = o.friend_id
     WHERE u.cycle_id = ? AND u.refund_due = 1 AND u.refunded_at IS NULL
     ORDER BY f.name
  `).all(cycleId);
  for (const order of friendOrders) {
    const amount = friendOwed(order);
    if (amount > 0) {
      refunds.push({ kind: 'friend', id: order.id, friend_id: order.friend_id, party: order.friend_name, via: null, amount });
    }
  }
  const guestOrders = db.prepare(`
    SELECT DISTINCT gord.id
      FROM undelivered_items u
      JOIN guest_orders gord ON gord.id = u.guest_order_id
     WHERE u.cycle_id = ? AND u.refund_due = 1 AND u.refunded_at IS NULL
  `).all(cycleId);
  for (const { id } of guestOrders) {
    const sub = loadGuestOrder(id);
    const amount = guestOwed(sub);
    if (amount > 0) {
      const host = db.prepare('SELECT name FROM friends WHERE id = ?').get(sub.host_friend_id);
      refunds.push({ kind: 'guest', id: sub.id, friend_id: null, party: sub.guest_name, via: host ? host.name : null, amount });
    }
  }
  return refunds;
}

// Everything still IN the orders of a round, grouped by coffee + pack size — the
// admin's „Čo nedorazilo" list: who ordered it, and how many pieces each.
export function cycleLines(cycleId) {
  const friendLines = db.prepare(`
    SELECT oi.id AS item_id, oi.quantity, oi.packed, oi.deferred, oi.price, oi.variant, oi.product_id,
           p.name AS product_name, p.purpose, p.roastery, p.variant_label,
           f.name AS party, o.id AS order_id, o.handed_over_at
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      JOIN friends f ON f.id = o.friend_id
      JOIN products p ON p.id = oi.product_id
     WHERE o.cycle_id = ? AND o.status = 'submitted'
  `).all(cycleId).map((row) => ({ ...row, kind: 'friend', via: null }));
  const guestLines = db.prepare(`
    SELECT gi.id AS item_id, gi.quantity, gi.packed, gi.deferred, gi.price, gi.variant, gi.product_id,
           p.name AS product_name, p.purpose, p.roastery, p.variant_label,
           gord.guest_name AS party, hf.name AS via, gord.id AS guest_order_id, gord.handed_over_at
      FROM guest_order_items gi
      JOIN guest_orders gord ON gord.id = gi.guest_order_id
      JOIN guest_order_links glink ON glink.id = gord.link_id
      JOIN friends hf ON hf.id = glink.host_friend_id
      JOIN products p ON p.id = gi.product_id
     WHERE glink.cycle_id = ? AND COALESCE(gord.status, 'submitted') <> 'cancelled'
  `).all(cycleId).map((row) => ({ ...row, kind: 'guest' }));

  const products = new Map();
  const keyOf = (row) => `${row.product_id}|${row.variant}`;
  const ensure = (row) => {
    const key = keyOf(row);
    if (!products.has(key)) {
      products.set(key, {
        key,
        product_id: row.product_id,
        product_name: row.product_name || 'Produkt',
        purpose: row.purpose || null,
        roastery: row.roastery || null,
        variant: row.variant,
        variant_label: row.variant_label || null,
        ordered: 0,
        undelivered: 0,
        later: 0,
        lines: [],
      });
    }
    return products.get(key);
  };
  for (const row of [...friendLines, ...guestLines]) {
    const product = ensure(row);
    product.ordered += row.quantity;
    product.lines.push({
      kind: row.kind,
      item_id: row.item_id,
      party: row.party,
      via: row.via,
      quantity: row.quantity,
      packed: row.packed ? 1 : 0,
      deferred: row.deferred ? 1 : 0,
      handed_over: row.handed_over_at ? 1 : 0,
    });
    if (row.deferred) product.later += row.quantity;
  }
  for (const record of cycleRecords(cycleId)) {
    ensure(record).undelivered += record.quantity;
  }
  const list = [...products.values()];
  for (const product of list) {
    product.lines.sort((a, b) => String(a.party || '').localeCompare(String(b.party || ''), 'sk'));
  }
  list.sort((a, b) =>
    String(a.roastery || '').localeCompare(String(b.roastery || ''), 'sk')
    || String(a.purpose || '').localeCompare(String(b.purpose || ''), 'sk')
    || String(a.product_name).localeCompare(String(b.product_name), 'sk')
    || String(a.variant).localeCompare(String(b.variant)));
  return list;
}

// The „dodám neskôr" lines of a round, flat — the admin's „Dlhujem dodať" list.
export function cycleLater(cycleId) {
  const out = [];
  for (const product of cycleLines(cycleId)) {
    for (const line of product.lines) {
      if (!line.deferred) continue;
      out.push({
        kind: line.kind,
        item_id: line.item_id,
        party: line.party,
        via: line.via,
        quantity: line.quantity,
        handed_over: line.handed_over,
        product_id: product.product_id,
        product_name: product.product_name,
        purpose: product.purpose,
        variant: product.variant,
        variant_label: product.variant_label,
      });
    }
  }
  out.sort((a, b) => String(a.party || '').localeCompare(String(b.party || ''), 'sk'));
  return out;
}

// What the PARTY is told about their own order (the friend's order GET, the guest's
// status page): which lines are late and which were taken out, and what happens to
// the money. Deliberately small — no admin note, no ids, no other party.
//   refund: 'none' (was not paid — the amount to pay is simply lower)
//         | 'due'  (paid — the money is going back to the account)
//         | 'done' (sent back)
export function orderIssues({ orderId = null, guestOrderId = null }) {
  const friend = orderId !== null;
  const key = friend ? orderId : guestOrderId;
  if (key === null || key === undefined) return { later: [], undelivered: [] };
  const table = friend ? 'order_items' : 'guest_order_items';
  const parent = friend ? 'order_id' : 'guest_order_id';
  const later = db.prepare(`
    SELECT p.name AS product_name, p.purpose, p.variant_label, i.variant, i.quantity
      FROM ${table} i
      JOIN products p ON p.id = i.product_id
     WHERE i.${parent} = ? AND i.deferred = 1
     ORDER BY i.id
  `).all(key);
  const undelivered = db.prepare(`
    SELECT p.name AS product_name, p.purpose, p.variant_label, u.variant, u.quantity, u.amount,
           u.refund_due, u.refunded_at
      FROM undelivered_items u
      LEFT JOIN products p ON p.id = u.product_id
     WHERE u.${parent} = ?
     ORDER BY u.id
  `).all(key).map((row) => ({
    product_name: row.product_name || 'Produkt',
    purpose: row.purpose || null,
    variant_label: row.variant_label || null,
    variant: row.variant,
    quantity: row.quantity,
    amount: row.amount,
    refund: row.refunded_at ? 'done' : (row.refund_due ? 'due' : 'none'),
  }));
  return { later, undelivered };
}
