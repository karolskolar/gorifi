// Module 22 — the ONE loader of `rankTopCoffees()`'s input rows (docs/specification/22-top-coffees.md §API).
//
// Two routes read the circle ranking: `GET /api/top-coffees` (the whole answer) and
// module 23's `GET /api/my-stats/:friendId` (its „Ochutnané N z M" card needs the same
// Top N the friend sees on the Top 5 screen). The SELECTs live here so the second route
// is a second CALLER, never a second copy of the four queries.
//
// ⚠ THIS FILE ONLY SELECTS. Every rule — which rounds count (D1), which lines count
// (submitted friend / non-cancelled guest), the weighing (D3), the Caramelo merge (D7),
// eligibility and ranking — is `helpers/top-coffees.js`, the ONE home of the metric,
// which is pure so the spec can pin it with synthetic rows. That is why the friend
// SELECTs below carry NO status/type predicate: a `WHERE status IN (…)` here would be a
// second copy of D1 that §1 cannot see. (The guest half is the one exception, by the
// one-home rule: `guestCycleItems()` filters cancelled sub-orders itself and is asked
// for the round ids that `isCountedCycle` — the helper's D1 — selected.)
//
// Guests are a SECOND query merged in JS, never a second LEFT JOIN on the friend half
// (CLAUDE.md, guest aggregates) — and that query is `helpers/guest-aggregation.js
// guestCycleItems()`, the ONE home of the guest half (it already drops cancelled
// sub-orders, so its rows carry no status; `isCountedSale` reads a status-less guest row
// as submitted).
//
// `name` / `created_at` on the rounds and `roastery` on the catalogue are ADDITIVE
// columns for module 23; `rankTopCoffees()` reads neither.
import db from '../db/schema.js';
import { isCountedCycle } from './top-coffees.js';
import { guestCycleItems } from './guest-aggregation.js';

/** @returns {{ cycles: object[], catalog: object[], offered: object[], sales: object[] }} */
export function loadTopCoffeeInputs() {
  const cycles = db.all('SELECT id, name, type, status, created_at FROM order_cycles');
  const catalog = db.all('SELECT id, name, purpose, roastery FROM coffee_products');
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

  return { cycles, catalog, offered, sales: [...friendLines, ...guestLines] };
}
