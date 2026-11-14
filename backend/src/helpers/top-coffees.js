// Module 22 — „Top 5 káv": THE ONE HOME OF THE METRIC (docs/specification/22-top-coffees.md).
//
// ⚠ PURE — no DB import, no I/O. `routes/top-coffees.js` does the SELECTs and passes the
// raw rows in; every RULE (which rounds count, which lines count, how a line is weighed,
// which catalogue rows merge, eligibility, ranking, ~~the cut~~ the ORDER) lives here, so
// `e2e/tests/top-coffees.spec.js` §1 imports this file with plain node and pins each
// decision with synthetic rows. A rule re-stated in the route's SQL would be a second
// home that §1 cannot see — which is why the route selects UNFILTERED rows (every round,
// every line with its status) and this file does the filtering.
//
// The metric (D2): a coffee's share = Σ its amount ÷ Σ its TYPE's amount, both summed
// over ONLY the counted rounds in which that coffee was on offer — ONE division over the
// pooled sums, never an average of per-round shares (a bigger round weighs more).
//
// ⚠ THE CUT IS NOT HERE ANY MORE (PO 2026-11-14, 22 §D5): `items` is the WHOLE eligible
// ranking of a type, in order, and `top` (5 / 3) is how many the compact screen shows —
// `PortalTopCoffees.vue` takes `items.slice(0, top)` until the friend expands the list.
// `tied` is therefore decided over the whole list (D9), not among a shown prefix.
//
// ⚠ D11: the output carries shares and round counts ONLY. No kilograms, no packs, no
// money, no ids ever leave this function — the friend surface must never show volumes.
import { variantToKg } from './analytics.js';

/** The four ranked types, in the response's FIXED order (D5: Top 5 / Top 3). */
export const TOP_COFFEE_TYPES = [
  { key: 'espresso', label: 'Espresso', top: 5, purposes: ['Espresso'] },
  { key: 'filter', label: 'Filter', top: 5, purposes: ['Filter'] },
  { key: 'filter_special', label: 'Filter Special', top: 5, purposes: ['Filter Special'] },
  // Capsules live under BOTH catalogue spellings — one bucket.
  { key: 'capsules', label: 'Kapsule', top: 3, purposes: ['Nespresso', 'Kapsule'] },
];

export const CAPSULES = 'capsules';

/** D4 — a coffee is ranked only once it was on offer in this many counted rounds. */
export const MIN_OFFERED = 2;

/** D7 — the merged entry's display name and note. */
export const CARAMELO_NAME = 'Brazil Caramelo';
export const CARAMELO_NOTE = 'Všetky praženia spolu';

const PURPOSE_TO_TYPE = new Map(
  TOP_COFFEE_TYPES.flatMap((t) => t.purposes.map((p) => [p, t.key]))
);

/** The catalogue purpose → type key, or `null` for an unranked purpose (Brew Bags, …). */
export function typeKeyOfPurpose(purpose) {
  return typeof purpose === 'string' && PURPOSE_TO_TYPE.has(purpose) ? PURPOSE_TO_TYPE.get(purpose) : null;
}

/**
 * D1 — a COUNTED round: a coffee round (`COALESCE(type,'coffee') = 'coffee'`, the
 * predicate `routes/analytics.js /coffee` uses) that is `locked` or `completed`. An open
 * or planned round never counts, so the ranking moves exactly once per round: at the lock.
 */
export function isCountedCycle(cycle) {
  if (!cycle) return false;
  const type = cycle.type == null ? 'coffee' : cycle.type;
  return type === 'coffee' && (cycle.status === 'locked' || cycle.status === 'completed');
}

/**
 * A COUNTED sale line: a friend line of a `submitted` order, or a guest line whose
 * sub-order is not `cancelled` (a NULL guest status is a legacy `submitted`).
 *
 * ⚠ Guest lines reach the route through `helpers/guest-aggregation.js guestCycleItems()`
 * (the ONE home of the guest half), which has ALREADY dropped cancelled sub-orders and
 * carries no `status` — so the route passes them as `{ kind: 'guest' }` with no status,
 * which this predicate reads as `submitted` ON PURPOSE. The cancelled branch stays as
 * defence in depth (and is what §1's cancelled-guest test pins): a guest row that does
 * carry `status: 'cancelled'` is never counted, whoever built it.
 */
export function isCountedSale(line) {
  if (!line) return false;
  if (line.kind === 'guest') return (line.status == null ? 'submitted' : line.status) !== 'cancelled';
  if (line.kind === 'friend') return line.status === 'submitted';
  return false;
}

/**
 * D3 — what one line weighs: PACKS (`quantity`) for capsules, kilograms for the bean
 * types. `variantToKg()` is reused because it gives the PHYSICAL weight for every variant
 * of the spec's reference table (250g .25, 500g .5, 1kg 1, 150g .15, 200g .2, 20pc5g .1,
 * 8pc12g .096 — `volumeKg()` would NOT: it zeroes the pack variants). An unknown variant
 * weighs 0 (dropped, never guessed).
 *
 * ⚠ OWN-PROPERTY SAFETY: `variantToKg` indexes a plain object literal, so `'constructor'`
 * / `'__proto__'` resolve to inherited members and the product is NaN — the `isFinite`
 * test maps that to 0, as it does a non-string variant or a junk quantity.
 */
export function saleAmount(typeKey, variant, quantity) {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) return 0;
  if (typeKey === CAPSULES) return quantity;
  if (typeof variant !== 'string') return 0;
  const kg = variantToKg(variant, quantity);
  return Number.isFinite(kg) && kg > 0 ? kg : 0;
}

/** Lower-case, diacritics and punctuation stripped, single spaces: „Brazil, Caramelo – X" → „brazil caramelo x". */
export function normaliseCoffeeName(name) {
  return String(name ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * D7 — a roast of Brazil Caramelo: the normalised name starts with the WORDS „brazil
 * caramelo", the coffee is not a capsule and not a decaf. A NAME rule, never an id list,
 * so a future roast merges by itself; „Brazil Carameloso" is a different word.
 * Decaf = any word starting „decaf" (decaf, decaffeinated, …) or the Slovak „bez kofe…"
 * (bez kofeínu — the diacritics are already gone after normalisation).
 */
const DECAF = /\bdecaf|\bbez kofe/;
export function isCarameloRoast(name, typeKey) {
  if (typeKey === CAPSULES) return false;
  const n = normaliseCoffeeName(name);
  if (n !== 'brazil caramelo' && !n.startsWith('brazil caramelo ')) return false;
  return !DECAF.test(n);
}

/**
 * OFFERED (spec §Data rules, review 2026-11-14): a (catalogue coffee, counted round) pair
 * a friend could actually order — a `products` row with `active = 1`, OR a pair with a
 * counted sale (a coffee removed after somebody ordered it was on offer). ⚠ `active` is
 * read STRICTLY (1 or true): the admin's catalogue untick and the product DELETE only set
 * `active = 0`, and an unticked mistake must not count as an order the coffee was never
 * sold in — so an absent flag fails closed.
 */
export function isActiveOffer(row) {
  return !!row && (row.active === 1 || row.active === true);
}

/**
 * A COUNTED sale line (the caller has already applied `isCountedSale` and D1) proves its
 * (coffee, round) pair was on offer when it ordered a real quantity. A cancelled guest or
 * a draft friend line never reaches this — it proves nothing.
 */
function provesOffer(line) {
  return typeof line.quantity === 'number' && Number.isFinite(line.quantity) && line.quantity > 0;
}

/**
 * A catalogue row → its ranking ENTRY: the merged one for a Caramelo roast (D7), its own
 * for every other coffee (D8), or `null` when the row is missing or of an unranked
 * purpose (Brew Bags, …). Exported because module 23's `helpers/my-stats.js` groups a
 * friend's OWN lines by the very same entry — one home of the merge, never a second copy.
 */
export function coffeeEntry(row) {
  const typeKey = row ? typeKeyOfPurpose(row.purpose) : null;
  if (!typeKey) return null;
  return isCarameloRoast(row.name, typeKey)
    ? { key: `caramelo:${typeKey}`, typeKey, name: CARAMELO_NAME, note: CARAMELO_NOTE }
    : { key: `id:${row.id}`, typeKey, name: String(row.name ?? ''), note: null };
}

const roundShare = (share) => Math.round(share * 10) / 10;

/**
 * The whole answer of `GET /api/top-coffees`.
 *
 * @param {object}   input
 * @param {object[]} input.cycles   `{ id, type, status }` — EVERY round; filtered here (D1).
 * @param {object[]} input.catalog  `{ id, name, purpose }` — `coffee_products`.
 * @param {object[]} input.offered  `{ coffee_id, cycle_id, active }` — `products` rows with a source id.
 * @param {object[]} input.sales    `{ coffee_id, cycle_id, variant, quantity, kind: 'friend'|'guest', status? }`.
 */
export function rankTopCoffees({ cycles = [], catalog = [], offered = [], sales = [] } = {}) {
  const counted = new Set(cycles.filter(isCountedCycle).map((c) => c.id));
  const catalogById = new Map(catalog.map((c) => [c.id, c]));

  // A catalogue id → its ranking entry (merged for Caramelo, D7; its own for every
  // other coffee, D8), or null when the row is unknown or of an unranked purpose.
  const entryCache = new Map();
  function entryOf(coffeeId) {
    if (coffeeId == null) return null;
    if (entryCache.has(coffeeId)) return entryCache.get(coffeeId);
    const entry = coffeeEntry(catalogById.get(coffeeId));
    entryCache.set(coffeeId, entry);
    return entry;
  }

  const entries = new Map(); // key → { entry, rounds:Set, amountByRound:Map }
  const typeRounds = new Map(TOP_COFFEE_TYPES.map((t) => [t.key, new Set()])); // D10
  const typeAmountByRound = new Map(TOP_COFFEE_TYPES.map((t) => [t.key, new Map()]));
  const slot = (entry) => {
    let s = entries.get(entry.key);
    if (!s) entries.set(entry.key, (s = { entry, rounds: new Set(), amountByRound: new Map() }));
    return s;
  };
  const add = (map, k, v) => map.set(k, (map.get(k) || 0) + v);

  // The OFFERED pairs (see `isActiveOffer`): every ACTIVE row, plus every pair a counted
  // sale proves. Both D2's denominator (an entry's rounds) and D10's per-type N read
  // this one set, so an inactive unsold row moves neither.
  const markOffered = (coffeeId, cycleId) => {
    const entry = entryOf(coffeeId);
    if (!entry) return;
    slot(entry).rounds.add(cycleId);
    typeRounds.get(entry.typeKey).add(cycleId);
  };
  for (const o of offered) {
    if (!o || !counted.has(o.cycle_id) || !isActiveOffer(o)) continue;
    markOffered(o.coffee_id, o.cycle_id);
  }

  for (const line of sales) {
    if (!line || !counted.has(line.cycle_id) || !isCountedSale(line)) continue;
    const entry = entryOf(line.coffee_id);
    if (!entry) continue;
    if (provesOffer(line)) markOffered(line.coffee_id, line.cycle_id);
    const amount = saleAmount(entry.typeKey, line.variant, line.quantity);
    if (!amount) continue;
    add(typeAmountByRound.get(entry.typeKey), line.cycle_id, amount);
    add(slot(entry).amountByRound, line.cycle_id, amount);
  }

  const types = TOP_COFFEE_TYPES.map((type) => {
    const typeTotals = typeAmountByRound.get(type.key);
    const eligible = [];
    for (const { entry, rounds, amountByRound } of entries.values()) {
      if (entry.typeKey !== type.key || rounds.size < MIN_OFFERED) continue;
      // D2 — both sums run over THIS coffee's offered rounds only.
      let own = 0;
      let all = 0;
      for (const round of rounds) {
        own += amountByRound.get(round) || 0;
        all += typeTotals.get(round) || 0;
      }
      const share = all > 0 ? (own / all) * 100 : 0;
      eligible.push({ name: entry.name, note: entry.note, share, rounded: roundShare(share), offered: rounds.size });
    }

    // The ORDER: exact share desc, then more offered rounds, then name (Slovak collation).
    // ~~The cut~~ — `items` is the whole eligible list since PO 2026-11-14 (D5); `top` is
    // only how many the compact view shows, and the view slices.
    eligible.sort((a, b) => (b.share - a.share) || (b.offered - a.offered) || a.name.localeCompare(b.name, 'sk'));

    // D9 — equal at ONE decimal ⇒ the same rank, competition style (1, 2, 3, 3, 5).
    // The sort is by exact share, so equal rounded values are contiguous.
    const ranked = eligible.map((e) => ({ ...e }));
    for (let i = 0; i < ranked.length; i++) {
      const prev = ranked[i - 1];
      const next = ranked[i + 1];
      ranked[i].rank = prev && prev.rounded === ranked[i].rounded ? prev.rank : i + 1;
      // ~~`tied` is decided AFTER the cut, among the SHOWN entries only (review
      // 2026-11-14)~~ — SUPERSEDED the same day: there is no cut here, so `tied` is a
      // neighbour with an equal rounded share anywhere in the list. The lone „Delené
      // 5. miesto" that rule guarded against cannot render: ~~the compact view shows no tie
      // label at all, and the expanded one shows both partners~~ the view renders no tie
      // label in either state (TC-T7 — a tie is two rows wearing the same rank number).
      ranked[i].tied = !!((prev && prev.rounded === ranked[i].rounded) || (next && next.rounded === ranked[i].rounded));
    }

    return {
      key: type.key,
      label: type.label,
      top: type.top,
      orders_count: typeRounds.get(type.key).size,
      items: ranked.map((e) => ({
        rank: e.rank,
        tied: e.tied,
        name: e.name,
        note: e.note,
        share: e.rounded,
        offered_count: e.offered,
      })),
    };
  });

  return { orders_count: counted.size, types };
}
