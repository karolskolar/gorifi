// Module 23 — „Moja káva v číslach": GET /api/my-stats/:friendId
// (docs/specification/23-my-stats.md §API).
//
// A FRIEND read of that friend's OWN figures: `requireFriendOwner` FIRST (anonymous ⇒
// 401, another friend's Bearer ⇒ 403 — before the row lookup, so an unknown id is no
// oracle for a stranger), then 404 for an id that names no friend. Read-only, no body,
// no query parameter, no limiter, `Cache-Control: no-store`. Mounted BARE in `index.js`;
// it is NOT an admin route and must never join `ADMIN_ENDPOINTS` (an admin token alone
// is not a friend → 401).
//
// ⚠ THIS FILE ONLY SELECTS. The friend's rows are scoped by `friend_id` (identity) and
// carry NO status/type predicate — which orders and rounds count is
// `helpers/my-stats.js computeMyStats()`, pure and pinned by `my-stats.spec.js` §1.
// The circle ranking is module 22's, loaded by ITS one loader
// (`helpers/top-coffees-data.js`) and ranked by ITS one helper — this route re-states
// neither. No guest row is read: per-friend figures never include guests.
import { Router } from 'express';
import db from '../db/schema.js';
import { requireFriendOwner } from '../middleware/friend-auth.js';
import { rankTopCoffees } from '../helpers/top-coffees.js';
import { loadTopCoffeeInputs } from '../helpers/top-coffees-data.js';
import { computeMyStats } from '../helpers/my-stats.js';

const router = Router();

router.get('/:friendId', (req, res) => {
  const owner = requireFriendOwner(req, req.params.friendId);
  if (owner.error) {
    return res.status(owner.status).json({ error: owner.error });
  }

  // A non-numeric id can only get here under the shared password (a Bearer session
  // compared unequal above); SQLite's affinity makes it a plain miss, never a throw.
  const friend = db.get('SELECT id FROM friends WHERE id = ?', [req.params.friendId]);
  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  const inputs = loadTopCoffeeInputs();
  const orders = db.all(
    `SELECT id, cycle_id, status, total, delivery_fee, submitted_at, created_at
       FROM orders
      WHERE friend_id = ?`,
    [friend.id]
  );
  const lines = db.all(
    `SELECT oi.order_id, oi.variant, oi.quantity, oi.price,
            p.source_coffee_product_id AS coffee_id,
            p.name AS product_name, p.purpose AS product_purpose, p.roastery AS product_roastery
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       JOIN products p ON p.id = oi.product_id
      WHERE o.friend_id = ?`,
    [friend.id]
  );

  res.set('Cache-Control', 'no-store');
  res.json(computeMyStats({
    cycles: inputs.cycles,
    orders,
    lines,
    catalog: inputs.catalog,
    ranking: rankTopCoffees(inputs),
  }));
});

export default router;
