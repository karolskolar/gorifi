import { Router } from 'express';
import db from '../db/schema.js';
import { requireAdmin } from '../middleware/admin-auth.js';
import { pickupLocationInUse, convertLocationKind, syncCollector } from '../helpers/pickup.js';

// PO 2026-12-12 (learnings 06 §collectors): a row is a PLACE or a PERSON who takes
// other friends' bags over. Anything else is a 400, never a stored third value.
const KINDS = ['place', 'person'];

// The friend a PERSON row is linked to: `null` clears the link, a positive integer
// must name an existing friend. Returns `{ ok, value }` — `ok: false` for every other
// shape (a string, a float, an array, an unknown id), which the routes answer with 400.
function parseFriendLink(raw) {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return { ok: false };
  const friend = db.prepare('SELECT id FROM friends WHERE id = ?').get(raw);
  return friend ? { ok: true, value: friend.id } : { ok: false };
}

const router = Router();

// GET /pickup-locations - List active locations (public, for friend order form)
// Optional query param: ?type=coffee or ?type=bakery to filter by cycle type
router.get('/', (req, res) => {
  const { type } = req.query;
  // ⚠ NAMED COLUMNS, never `*`: this route is PUBLIC, and a person row's `friend_id`
  // (which friend „Janči" is) is the admin's business, not an anonymous caller's.
  let sql = `SELECT id, name, address, active, created_at, for_coffee, for_bakery,
                    COALESCE(kind, 'place') AS kind
               FROM pickup_locations WHERE active = 1`;
  if (type === 'coffee') {
    sql += ' AND for_coffee = 1';
  } else if (type === 'bakery') {
    sql += ' AND for_bakery = 1';
  }
  sql += ' ORDER BY name';
  const locations = db.prepare(sql).all();
  res.json(locations);
});

// GET /pickup-locations/all - List all locations including inactive (admin)
router.get('/all', requireAdmin, (req, res) => {
  const locations = db.prepare('SELECT * FROM pickup_locations ORDER BY name').all();
  res.json(locations);
});

// POST /pickup-locations - Create location (admin)
router.post('/', requireAdmin, (req, res) => {
  const { name, address, for_coffee, for_bakery, kind, friend_id } = req.body;

  // ⚠ FUP-T12: folded into the existing required rule — same status, same message.
  if (typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Názov je povinný' });
  }

  if (kind !== undefined && !KINDS.includes(kind)) {
    return res.status(400).json({ error: 'Neplatný typ miesta', field: 'kind' });
  }
  const kindValue = kind || 'place';
  let friendLink = null;
  if (friend_id !== undefined) {
    const parsed = parseFriendLink(friend_id);
    // A friend link belongs to a PERSON row only.
    if (!parsed.ok || (parsed.value !== null && kindValue !== 'person')) {
      return res.status(400).json({ error: 'Priateľ nebol nájdený', field: 'friend_id' });
    }
    friendLink = parsed.value;
  }

  // `address` is OPTIONAL and has no rule of its own, so a non-string is treated as
  // if the key were absent (⇒ NULL on this INSERT) rather than refused with an
  // invented message. See the PATCH below for why it may not be coerced there.
  const addressValue = typeof address === 'string' ? address.trim() || null : null;

  const result = db.prepare(
    'INSERT INTO pickup_locations (name, address, for_coffee, for_bakery, kind, friend_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(name.trim(), addressValue, for_coffee !== undefined ? (for_coffee ? 1 : 0) : 1, for_bakery !== undefined ? (for_bakery ? 1 : 0) : 1, kindValue, friendLink);

  const location = db.prepare('SELECT * FROM pickup_locations WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json(location);
});

// PATCH /pickup-locations/:id - Update location (admin)
router.patch('/:id', requireAdmin, (req, res) => {
  const location = db.prepare('SELECT * FROM pickup_locations WHERE id = ?').get(req.params.id);
  if (!location) {
    return res.status(404).json({ error: 'Miesto nebolo nájdené' });
  }

  const { name, address, active, for_coffee, for_bakery, kind, friend_id } = req.body;

  // ⚠ `kind` and `friend_id` are validated BEFORE any write below: a refused body
  // must not leave the row half-updated (the name already renamed, the kind not).
  // The NAME's own rule is asked here too, for the same reason in the other
  // direction — re-classifying moves orders, and must not happen on a body the
  // name check further down is about to refuse. Same status, same message.
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
    return res.status(400).json({ error: 'Názov je povinný' });
  }
  if (kind !== undefined && !KINDS.includes(kind)) {
    return res.status(400).json({ error: 'Neplatný typ miesta', field: 'kind' });
  }
  const nextKind = kind !== undefined ? kind : (location.kind || 'place');
  let friendLink;
  if (friend_id !== undefined) {
    const parsed = parseFriendLink(friend_id);
    if (!parsed.ok || (parsed.value !== null && nextKind !== 'person')) {
      return res.status(400).json({ error: 'Priateľ nebol nájdený', field: 'friend_id' });
    }
    friendLink = parsed.value;
  }

  // Re-classifying MOVES every party that points at this row into the column its new
  // kind is stored in — `helpers/pickup.js convertLocationKind()`, one transaction.
  if (kind !== undefined && kind !== (location.kind || 'place')) {
    convertLocationKind(location.id, kind);
  }
  if (friendLink !== undefined) {
    db.prepare('UPDATE pickup_locations SET friend_id = ? WHERE id = ?').run(friendLink, location.id);
    // A new link is a new inheritance source: bundles with no place yet take the
    // linked friend's (open/locked rounds only).
    if (friendLink !== null) syncCollector(location.id);
  }

  if (name !== undefined) {
    // ⚠ FUP-T12: folded into the existing required rule — same status, same message.
    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Názov je povinný' });
    }
    db.prepare('UPDATE pickup_locations SET name = ? WHERE id = ?').run(name.trim(), req.params.id);
  }
  // ⚠ FUP-T12 — the optional-free-text shape (same as `friends.js`'s packeta_address):
  // a non-string is treated as if the key were absent and the write is SKIPPED. It may
  // not be coerced to NULL here — this is an UPDATE, so that would answer 200 while
  // silently wiping a real address. `null` stays in, because clearing by null is the
  // shipped convention.
  if (address !== undefined && (address === null || typeof address === 'string')) {
    db.prepare('UPDATE pickup_locations SET address = ? WHERE id = ?').run(address?.trim() || null, req.params.id);
  }
  if (active !== undefined) {
    db.prepare('UPDATE pickup_locations SET active = ? WHERE id = ?').run(active ? 1 : 0, req.params.id);
  }
  if (for_coffee !== undefined) {
    db.prepare('UPDATE pickup_locations SET for_coffee = ? WHERE id = ?').run(for_coffee ? 1 : 0, req.params.id);
  }
  if (for_bakery !== undefined) {
    db.prepare('UPDATE pickup_locations SET for_bakery = ? WHERE id = ?').run(for_bakery ? 1 : 0, req.params.id);
  }

  const updated = db.prepare('SELECT * FROM pickup_locations WHERE id = ?').get(req.params.id);
  res.json(updated);
});

// DELETE /pickup-locations/:id - Delete or soft-delete (admin)
router.delete('/:id', requireAdmin, (req, res) => {
  const location = db.prepare('SELECT * FROM pickup_locations WHERE id = ?').get(req.params.id);
  if (!location) {
    return res.status(404).json({ error: 'Miesto nebolo nájdené' });
  }

  // Is anybody's pickup pointed at this place?
  //
  // ⚠ FUP-T23 — ASK `helpers/pickup.js`, NEVER COUNT HERE. This line used to read
  // `SELECT COUNT(*) FROM orders WHERE pickup_location_id = ?` and so knew about only
  // ONE of the two stores a party's pickup can live in: a host with no own order
  // keeps theirs on `guest_order_links`, was invisible to that count, and had their
  // pickup point deleted out from under them (`loc<id>` with no row behind it). The
  // helper is the one home for the two-store rule in both directions — resolving a
  // party's store (`pickupTargetFor`) and counting a point's references — so this
  // route states the rule zero times.
  if (pickupLocationInUse(location.id)) {
    // Soft-delete: deactivate instead. `pickupOf()` / `delivery.js locationRow()`
    // both look names up WITHOUT `active = 1`, so the place keeps naming itself on
    // every party that already chose it while leaving the pickers' active list.
    db.prepare('UPDATE pickup_locations SET active = 0 WHERE id = ?').run(location.id);
  } else {
    db.prepare('DELETE FROM pickup_locations WHERE id = ?').run(location.id);
  }

  res.status(204).send();
});

export default router;
