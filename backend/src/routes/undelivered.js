// Undelivered order lines (PO 2026-12-13, learnings 18) — ADMIN ONLY, the whole
// mount is behind `requireAdmin` in index.js and every route here is listed in
// ADMIN_ENDPOINTS (e2e/tests/api-security.spec.js).
//
// The routes bind nothing themselves: `helpers/undelivered.js` is the one home of
// every rule and answers `{ ok:false, status, error, … }` for a refusal.
import { Router } from 'express';
import db from '../db/schema.js';
import {
  markUndelivered, restoreUndelivered, settleRefund,
  markLater, resolveLater, claimOverpaid,
  cycleLines, cycleRecords, cycleRefunds, cycleLater,
} from '../helpers/undelivered.js';

const router = Router();

function refuse(res, result) {
  const { status, error, ok, ...extra } = result;
  return res.status(status).json({ error, ...extra });
}

function overview(cycleId) {
  return {
    products: cycleLines(cycleId),
    later: cycleLater(cycleId),
    records: cycleRecords(cycleId),
    refunds: cycleRefunds(cycleId),
  };
}

// The „Nedodané" page of one round: what is still ordered (by coffee), what was
// taken out, and who is owed money back.
router.get('/cycle/:cycleId', (req, res) => {
  const cycle = db.prepare('SELECT id, name, status FROM order_cycles WHERE id = ?').get(req.params.cycleId);
  if (!cycle) return res.status(404).json({ error: 'Cyklus nebol nájdený' });
  res.json({ cycle, ...overview(cycle.id) });
});

// Take a line (or part of its quantity) out of an order.
//   { kind: 'friend' | 'guest', item_id, quantity, note? }
router.post('/', (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const result = markUndelivered({
    kind: body.kind,
    itemId: body.item_id,
    quantity: body.quantity,
    note: body.note,
  });
  if (!result.ok) return refuse(res, result);
  res.status(201).json({ record: result.record, total: result.total });
});

// The admin sent the money back: { kind: 'friend' | 'guest', id }.
// ⚠ Declared BEFORE `/:id` so „refund" is never read as a record id.
router.post('/refund', (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const result = settleRefund({ kind: body.kind, id: body.id });
  if (!result.ok) return refuse(res, result);
  res.json({ amount: result.amount });
});

// „Dodám neskôr": the coffee is late — { kind, item_id, quantity }. The line stays
// in the order and in its price; it just no longer holds the bag back.
router.post('/later', (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const result = markLater({ kind: body.kind, itemId: body.item_id, quantity: body.quantity });
  if (!result.ok) return refuse(res, result);
  res.status(201).json({ item_id: result.item_id });
});

// The late coffee was handed over — { kind, item_id }.
router.post('/later/delivered', (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const result = resolveLater({ kind: body.kind, itemId: body.item_id });
  if (!result.ok) return refuse(res, result);
  res.json({ item_id: result.item_id });
});

// The party paid the ORIGINAL amount after the line was taken: the difference is
// now owed back. No body.
router.post('/:id/overpaid', (req, res) => {
  const id = /^\d+$/.test(req.params.id) ? Number(req.params.id) : null;
  const result = claimOverpaid(id);
  if (!result.ok) return refuse(res, result);
  res.json({ record: result.record });
});

// Put a taken line back into its order.
router.delete('/:id', (req, res) => {
  const id = /^\d+$/.test(req.params.id) ? Number(req.params.id) : null;
  const result = restoreUndelivered(id);
  if (!result.ok) return refuse(res, result);
  res.json({ total: result.total });
});

export default router;
