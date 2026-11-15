// Module 23 — „Moja káva v číslach": THE ONE HOME OF A FRIEND'S OWN STATISTICS
// (docs/specification/23-my-stats.md).
//
// ⚠ PURE — no DB import, no I/O. `routes/my-stats.js` does the SELECTs and passes raw
// rows in; every RULE (which rounds count, which orders count, how a line is weighed,
// how coffees merge, the series, the denominators) lives here, so
// `e2e/tests/my-stats.spec.js` §1 imports this file with plain node and pins each
// decision with synthetic rows. The route's own SELECTs are scoped to ONE friend
// (identity, not a metric rule) and carry no status/type predicate.
//
// What is REUSED from module 22, never re-stated: a counted round (`isCountedCycle`, D1),
// the purpose → type map (`typeKeyOfPurpose`, `TOP_COFFEE_TYPES`), the catalogue row →
// entry merge (`coffeeEntry`, the Caramelo roasts are ONE coffee here too) and the circle
// ranking itself (`ranking` = `rankTopCoffees()`'s answer, handed in by the route).
//
// ⚠ PER-FRIEND, SO NO GUESTS (CLAUDE.md, guest aggregates): a friend's own figures are
// the friend's own `orders` rows only. Guest sub-orders a friend hosts are somebody
// else's coffee and never reach this function.
//
// ⚠ D11 DOES NOT APPLY TO THE OWN FIGURES, AND STILL APPLIES TO `circle`: kilograms,
// packs and money here are the friend's OWN, published only to that friend
// (`requireFriendOwner`). The `circle` block quotes the others' ranking and therefore
// carries what `/api/top-coffees` carries — rank, name, note, share — plus ONE own
// boolean, `tasted`. No volume, no money and no id of anybody else leaves this function.
//
// Units: weight is summed in integer GRAMS (a 150 g + 200 g + 1 kg mix never meets a
// float sum) and published as `grams`; the screen prints it with `lib/kg.js kgLabel()`.
// Money is the GOODS total (`orders.total`) — the Packeta fee is reported beside it,
// never inside it.
import { variantToKg } from './analytics.js';
import { roundMoney } from './pricing.js';
import { TOP_COFFEE_TYPES, coffeeEntry, isCountedCycle, normaliseCoffeeName } from './top-coffees.js';

/** A brand-new install's stand-in row (`helpers/friend-create.js`) is not a round. */
export const PLACEHOLDER_CYCLE = '_placeholder';

/** The label of a line whose coffee has no purpose at all. */
export const OTHER_TYPE_LABEL = 'Ostatné';

// ── „Káva na jednu šálku" (23 §UC-MS-006, PO 2026-11-14) ─────────────────────────
// `friends.cup_grams` is the friend's OWN dose behind the cup estimate. The column is
// NULL until the friend chooses one, and NULL means „the default" — which lives on the
// screen (`frontend/src/lib/my-stats.js DEFAULT_CUP_GRAMS`), never in the row, so the
// default can move without a back-fill. The two bounds below are mirrored there and
// pinned EQUAL by `my-stats.spec.js` §1.
export const CUP_GRAMS_MIN = 5;
export const CUP_GRAMS_MAX = 30;

const CUP_GRAMS_ERROR = {
  error: `Gramáž na jednu šálku musí byť celé číslo od ${CUP_GRAMS_MIN} do ${CUP_GRAMS_MAX} g`,
  field: 'cup_grams',
};

/**
 * The `cup_grams` key of a profile PATCH body. Absent ⇒ `{ value: undefined }` (the
 * column is untouched); an explicit `null` ⇒ `{ value: null }` (back to the default);
 * an integer NUMBER inside the bounds ⇒ itself. Everything else — a numeric string, a
 * float, `true`, `[15]`, `{}` — is `{ error, field }`: a 400, never a coercion and
 * never a 500 (the unbindable-body rule).
 */
export function parseCupGrams(body) {
  if (!body || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, 'cup_grams')) {
    return { value: undefined };
  }
  const raw = body.cup_grams;
  if (raw === null) return { value: null };
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= CUP_GRAMS_MIN && raw <= CUP_GRAMS_MAX) {
    return { value: raw };
  }
  return { ...CUP_GRAMS_ERROR };
}

/** `coffee_products.roastery`'s own column default — an unknown roastery reads as it. */
export const DEFAULT_ROASTERY = 'Goriffee';

// ── „Ušetrené oproti e-shopu" (23 §UC-MS-007, PO 2026-11-14) ─────────────────────
// The saving is counted from what the friend paid for GORIFFEE coffee only — the
// circle buys it at a discount off the roastery's e-shop price; Robo has no e-shop
// price to compare with. This file publishes the BASE (`goriffee_total`); the percentage and the saving
// itself are display arithmetic (`frontend/src/lib/my-stats.js eshopSaving()`), so the
// PO's number has one home and moving it needs no back-fill.
//
// ⚠ A line is Goriffee by the SAME roastery the „Pražiareň" breakdown resolves for it
// (catalogue row → the product's own column → the column default), never by a second
// lookup. Anchored and case-insensitive, like `lib/roasters.js`; any other roastery —
// Robo, or one this file has never heard of — is simply not in the base.
const GORIFFEE = /^goriffee$/i;

/** Is this (already resolved) roastery name the one the e-shop comparison is about? */
export function isGoriffee(roastery) {
  return typeof roastery === 'string' && GORIFFEE.test(roastery.trim());
}

/**
 * What one line cost: the SNAPSHOT `order_items.price` × quantity — never re-priced
 * from today's catalogue. A junk price is 0 (dropped, never guessed).
 */
export function lineMoney(price, quantity) {
  if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return 0;
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) return 0;
  return price * quantity;
}

const TYPE_LABELS = new Map(TOP_COFFEE_TYPES.map((t) => [t.key, t.label]));

/** A round that can appear in a friend's statistics: module 22's D1, minus the stand-in. */
export function isStatsCycle(cycle) {
  return isCountedCycle(cycle) && cycle.name !== PLACEHOLDER_CYCLE;
}

/**
 * What one line weighs, in whole grams — the PHYSICAL weight (`variantToKg`), capsule
 * and brew-bag packs included (20pc5g = 100 g). An unknown variant, a non-string variant
 * or a junk quantity weighs 0 (dropped, never guessed) — `'constructor'` resolves to an
 * inherited member of `variantToKg`'s table and the product is NaN, which `isFinite`
 * maps to 0 as well.
 */
export function lineGrams(variant, quantity) {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) return 0;
  if (typeof variant !== 'string') return 0;
  const kg = variantToKg(variant, quantity);
  return Number.isFinite(kg) && kg > 0 ? Math.round(kg * 1000) : 0;
}

/** The `YYYY-MM-DD` head of a stored timestamp, or `null`. */
export function dateOnly(value) {
  const m = typeof value === 'string' ? /^\d{4}-\d{2}-\d{2}/.exec(value) : null;
  return m ? m[0] : null;
}

const text = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const money = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const share = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

/**
 * The whole answer of `GET /api/my-stats/:friendId`.
 *
 * @param {object}   input
 * @param {object[]} input.cycles   `{ id, name, type, status, created_at }` — EVERY round; filtered here.
 * @param {object[]} input.orders   the friend's `{ id, cycle_id, status, total, delivery_fee, submitted_at, created_at }` — every status.
 * @param {object[]} input.lines    the friend's `{ order_id, variant, quantity, price, coffee_id, product_name, product_purpose, product_roastery }`.
 * @param {object[]} input.catalog  `{ id, name, purpose, roastery }` — `coffee_products`.
 * @param {object}   input.ranking  `rankTopCoffees()`'s answer (the circle's Top N).
 */
export function computeMyStats({ cycles = [], orders = [], lines = [], catalog = [], ranking = null } = {}) {
  // Oldest → newest; second-resolution `created_at` needs the id as a tie-break.
  const rounds = cycles
    .filter(isStatsCycle)
    .slice()
    .sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || (a.id - b.id));
  const roundIds = new Set(rounds.map((c) => c.id));
  const catalogById = new Map(catalog.map((c) => [c.id, c]));

  // A COUNTED order: the friend's own, `submitted`, in a counted round. A draft is not
  // an order; a submitted order in an open round counts once that round is uzavretá.
  const countedOrders = new Map();
  for (const o of orders) {
    if (!o || o.status !== 'submitted' || !roundIds.has(o.cycle_id)) continue;
    countedOrders.set(o.id, o);
  }

  // Per round: weight, money, the Packeta fee, the earliest order timestamp, and whether
  // anything was ordered at all (a submitted order with no real line ordered nothing).
  const perRound = new Map();
  const roundSlot = (cycleId) => {
    let s = perRound.get(cycleId);
    if (!s) perRound.set(cycleId, (s = { grams: 0, total: 0, fee: 0, feeOrders: 0, at: null, hasLine: false, orders: new Set() }));
    return s;
  };

  const coffees = new Map(); // entry key → { name, note, typeKey, typeLabel, grams, rounds:Set }
  const types = new Map(); // type key → { key, label, grams }
  const roasteries = new Map(); // name → grams
  const tastedNames = new Set(); // `${typeKey}|${entry name}` — what `circle` matches on
  let grams = 0;
  let goriffeeMoney = 0; // what the friend paid for Goriffee COFFEE lines — the saving's base

  for (const line of lines) {
    const order = line ? countedOrders.get(line.order_id) : null;
    if (!order) continue;
    if (typeof line.quantity !== 'number' || !Number.isFinite(line.quantity) || line.quantity <= 0) continue;
    const slot = roundSlot(order.cycle_id);
    slot.hasLine = true;
    slot.orders.add(order.id);

    const g = lineGrams(line.variant, line.quantity);
    if (!g) continue; // priceable but weightless (`unit`) — money only

    const row = line.coffee_id == null ? null : catalogById.get(line.coffee_id) || null;
    const ranked = coffeeEntry(row);
    // A coffee of an unranked purpose (Brew Bags, …) or a line with no catalogue row
    // still is a coffee the friend bought: its own entry, its purpose as the type label.
    const purpose = text(row ? row.purpose : null) || text(line.product_purpose);
    const name = ranked ? ranked.name : text(row ? row.name : null) || text(line.product_name) || '';
    const entryKey = ranked
      ? ranked.key
      : row ? `id:${row.id}` : `name:${normaliseCoffeeName(name)}|${normaliseCoffeeName(purpose)}`;
    const typeKey = ranked ? ranked.typeKey : `other:${normaliseCoffeeName(purpose)}`;
    const typeLabel = ranked ? TYPE_LABELS.get(ranked.typeKey) : purpose || OTHER_TYPE_LABEL;

    grams += g;
    slot.grams += g;

    let coffee = coffees.get(entryKey);
    if (!coffee) {
      coffees.set(entryKey, (coffee = {
        name, note: ranked ? ranked.note : null, typeKey, typeLabel, grams: 0, rounds: new Set(),
      }));
    }
    coffee.grams += g;
    coffee.rounds.add(order.cycle_id);
    if (ranked) tastedNames.add(`${ranked.typeKey}|${ranked.name}`);

    let type = types.get(typeKey);
    if (!type) types.set(typeKey, (type = { key: typeKey, label: typeLabel, grams: 0 }));
    type.grams += g;

    const roastery = text(row ? row.roastery : null) || text(line.product_roastery) || DEFAULT_ROASTERY;
    roasteries.set(roastery, (roasteries.get(roastery) || 0) + g);
    // Only a line that WEIGHS something got this far, so this is coffee, not a `unit`.
    if (isGoriffee(roastery)) goriffeeMoney += lineMoney(line.price, line.quantity);
  }

  // Money and dates come from the ORDER row, once per order that ordered something.
  for (const order of countedOrders.values()) {
    const slot = perRound.get(order.cycle_id);
    if (!slot || !slot.orders.has(order.id)) continue;
    slot.total += money(order.total);
    const fee = money(order.delivery_fee);
    if (fee > 0) {
      slot.fee += fee;
      slot.feeOrders += 1;
    }
    const at = text(order.submitted_at) || text(order.created_at);
    if (at && (!slot.at || at < slot.at)) slot.at = at;
  }

  const series = rounds.map((c) => {
    const slot = perRound.get(c.id);
    const ordered = !!(slot && slot.hasLine);
    return {
      cycle_id: c.id,
      name: String(c.name ?? ''),
      date: dateOnly(c.created_at),
      ordered,
      grams: ordered ? slot.grams : 0,
      total: ordered ? roundMoney(slot.total) : 0,
    };
  });

  const firstIndex = series.findIndex((r) => r.ordered);
  const orderedRounds = series.filter((r) => r.ordered);
  const ordersCount = orderedRounds.length;
  const total = roundMoney(orderedRounds.reduce((sum, r) => sum + r.total, 0));

  // The series: `current` runs back from the NEWEST counted round, `longest` is the best
  // run anywhere. A round before the friend's first order breaks neither — it is simply
  // before the series starts.
  let longest = 0;
  let run = 0;
  for (const r of series) {
    run = r.ordered ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  let current = 0;
  for (let i = series.length - 1; i >= 0 && series[i].ordered; i--) current++;

  // The biggest order by money; the newer one wins a tie.
  let biggest = null;
  for (const r of orderedRounds) {
    if (!biggest || r.total >= biggest.total) biggest = r;
  }

  let since = null;
  let feeTotal = 0;
  let feeOrders = 0;
  const fees = new Set();
  for (const c of rounds) {
    const slot = perRound.get(c.id);
    if (!slot || !slot.hasLine) continue;
    if (slot.at && (!since || slot.at < since)) since = slot.at;
    feeTotal += slot.fee;
    feeOrders += slot.feeOrders;
    if (slot.feeOrders > 0) fees.add(roundMoney(slot.fee / slot.feeOrders));
  }

  const coffeeItems = [...coffees.values()]
    .map((c) => ({
      name: c.name, note: c.note, type_key: c.typeKey, type_label: c.typeLabel, grams: c.grams, orders_count: c.rounds.size,
    }))
    .sort((a, b) => (b.grams - a.grams) || (b.orders_count - a.orders_count) || a.name.localeCompare(b.name, 'sk'));

  const circle = ((ranking && Array.isArray(ranking.types)) ? ranking.types : [])
    .map((type) => {
      const top = Number.isInteger(type.top) && type.top > 0 ? type.top : 5;
      const items = (Array.isArray(type.items) ? type.items : []).slice(0, top).map((it) => ({
        rank: it.rank,
        tied: !!it.tied,
        name: it.name,
        note: it.note ?? null,
        share: it.share,
        tasted: tastedNames.has(`${type.key}|${it.name}`),
      }));
      return { key: type.key, label: type.label, top, tasted_count: items.filter((it) => it.tasted).length, items };
    })
    .filter((type) => type.items.length > 0);

  return {
    orders_count: ordersCount,
    // „N z M": the counted rounds since the friend's FIRST order, that one included.
    rounds_count: firstIndex === -1 ? 0 : series.length - firstIndex,
    since: dateOnly(since),
    grams,
    total,
    // The part of `total` paid for Goriffee coffee — the base of „Ušetrené oproti e-shopu".
    goriffee_total: roundMoney(goriffeeMoney),
    avg_total: ordersCount ? roundMoney(total / ordersCount) : 0,
    avg_grams: ordersCount ? Math.round(grams / ordersCount) : 0,
    packeta: {
      count: feeOrders,
      fee_total: roundMoney(feeTotal),
      // The fee of ONE order when every Packeta order paid the same, else `null`.
      fee: fees.size === 1 ? [...fees][0] : null,
    },
    streak: { current, longest },
    biggest: biggest
      ? { cycle_id: biggest.cycle_id, name: biggest.name, date: biggest.date, total: biggest.total, grams: biggest.grams }
      : null,
    rounds: series,
    coffees: { distinct: coffeeItems.length, items: coffeeItems },
    types: [...types.values()]
      .map((t) => ({ key: t.key, label: t.label, grams: t.grams, share: share(t.grams, grams) }))
      .sort((a, b) => (b.grams - a.grams) || a.label.localeCompare(b.label, 'sk')),
    roasteries: [...roasteries.entries()]
      .map(([name, g]) => ({ name, grams: g }))
      .sort((a, b) => (b.grams - a.grams) || a.name.localeCompare(b.name, 'sk')),
    circle,
  };
}
