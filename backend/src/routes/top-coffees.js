// Module 22 — „Top 5 káv": GET /api/top-coffees (docs/specification/22-top-coffees.md §API).
//
// Friend-authenticated, read-only, no body, no query parameter, no limiter (an
// authenticated read like the other friend GETs), `Cache-Control: no-store`. Mounted
// BARE in `index.js` — the route gates itself with `validateFriendAuth` (Bearer session or
// the legacy shared password; its error/status are passed through). It is NOT an admin
// route and must never join `ADMIN_ENDPOINTS`: an admin token alone is not a friend → 401.
//
// ⚠ THIS FILE ONLY SELECTS. Every rule — which rounds count (D1), which lines count
// (submitted friend / non-cancelled guest), the weighing (D3), the Caramelo merge (D7),
// eligibility and ranking (~~and the cut~~ — the helper returns the WHOLE eligible list
// since PO 2026-11-14; the compact view slices to `top`) — is `helpers/top-coffees.js`, the ONE home of the
// metric, which is pure so the spec can pin it with synthetic rows. That is why the
// friend SELECTs below carry NO status/type predicate: a `WHERE status IN (…)` here would be a
// second copy of D1 that §1 cannot see. (The guest half is the one exception, by the
// one-home rule: `guestCycleItems()` filters cancelled sub-orders itself and is asked
// for the round ids that `isCountedCycle` — the helper's D1 — selected.) Nothing is stored; the answer is computed per
// request (a few thousand rows at most).
//
// Guests are a SECOND query merged in JS, never a second LEFT JOIN on the friend half
// (CLAUDE.md, guest aggregates) — and that query is `helpers/guest-aggregation.js
// guestCycleItems()`, the ONE home of the guest half (it already drops cancelled
// sub-orders, so its rows carry no status; `isCountedSale` reads a status-less guest row
// as submitted). It is handed the COUNTED round ids, derived with the pure helper's own
// `isCountedCycle` — never a second copy of D1. The answer carries shares and round counts
// only (D11).
import { Router } from 'express';
import db from '../db/schema.js';
import { validateFriendAuth } from '../middleware/friend-auth.js';
import { rankTopCoffees, isCountedCycle } from '../helpers/top-coffees.js';
import { guestCycleItems } from '../helpers/guest-aggregation.js';

const router = Router();

router.get('/', (req, res) => {
  const auth = validateFriendAuth(req);
  if (auth.error) {
    return res.status(auth.status).json({ error: auth.error });
  }

  const cycles = db.all('SELECT id, type, status FROM order_cycles');
  const catalog = db.all('SELECT id, name, purpose FROM coffee_products');
  // `active` rides along: OFFERED = an active row OR a counted sale — the helper decides.
  const offered = db.all(
    `SELECT DISTINCT source_coffee_product_id AS coffee_id, cycle_id, active
       FROM products
      WHERE source_coffee_product_id IS NOT NULL`
  );
  const friendLines = db.all(
    `SELECT p.source_coffee_product_id AS coffee_id, o.cycle_id, oi.variant, oi.quantity,
            'friend' AS kind, o.status
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       JOIN products p ON p.id = oi.product_id
      WHERE p.source_coffee_product_id IS NOT NULL`
  );
  const countedIds = cycles.filter(isCountedCycle).map((c) => c.id);
  const guestLines = guestCycleItems(countedIds)
    .filter((it) => it.coffee_id != null)
    .map((it) => ({
      coffee_id: it.coffee_id, cycle_id: it.cycle_id, variant: it.variant, quantity: it.quantity, kind: 'guest',
    }));

  res.set('Cache-Control', 'no-store');
  res.json(rankTopCoffees({ cycles, catalog, offered, sales: [...friendLines, ...guestLines] }));
});

export default router;
