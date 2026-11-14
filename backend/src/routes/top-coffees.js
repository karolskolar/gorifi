// Module 22 — „Top 5 káv": GET /api/top-coffees (docs/specification/22-top-coffees.md §API).
//
// Friend-authenticated, read-only, no body, no query parameter, no limiter (an
// authenticated read like the other friend GETs), `Cache-Control: no-store`. Mounted
// BARE in `index.js` — the route gates itself with `validateFriendAuth` (Bearer session or
// the legacy shared password; its error/status are passed through). It is NOT an admin
// route and must never join `ADMIN_ENDPOINTS`: an admin token alone is not a friend → 401.
//
// ⚠ THIS FILE HOLDS NO RULE AND NO SQL. The four SELECTs are `helpers/top-coffees-data.js
// loadTopCoffeeInputs()` (shared with module 23's `routes/my-stats.js`, which needs the
// same circle ranking — one loader, two callers), and they are UNFILTERED on purpose:
// every rule — which rounds count (D1), which lines count (submitted friend /
// non-cancelled guest), the weighing (D3), the Caramelo merge (D7), eligibility and
// ranking (~~and the cut~~ — the helper returns the WHOLE eligible list since PO
// 2026-11-14; the compact view slices to `top`) — is `helpers/top-coffees.js`, the ONE
// home of the metric, which is pure so the spec can pin it with synthetic rows. Nothing
// is stored; the answer is computed per request (a few thousand rows at most). It
// carries shares and round counts only (D11).
import { Router } from 'express';
import { validateFriendAuth } from '../middleware/friend-auth.js';
import { rankTopCoffees } from '../helpers/top-coffees.js';
import { loadTopCoffeeInputs } from '../helpers/top-coffees-data.js';

const router = Router();

router.get('/', (req, res) => {
  const auth = validateFriendAuth(req);
  if (auth.error) {
    return res.status(auth.status).json({ error: auth.error });
  }

  res.set('Cache-Control', 'no-store');
  res.json(rankTopCoffees(loadTopCoffeeInputs()));
});

export default router;
