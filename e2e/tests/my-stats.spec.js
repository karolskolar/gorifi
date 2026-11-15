// Module 23 — „Moja káva v číslach": a friend's OWN statistics, three tabs inside
// „Moje objednávky" (docs/specification/23-my-stats.md).
//
//   §1  the pure homes — `backend/src/helpers/my-stats.js computeMyStats()` and
//       `frontend/src/lib/my-stats.js`, imported with plain `node` (this repo's
//       substitute for a unit test) — plus the route's source pins
//   §2  `GET /api/my-stats/:friendId` — identity, the closed payload, live data
//   §3  the view — tabs + `?tab=`, the drawer row, the three tabs' figures, the
//       loading / error / empty states, 320 px, the vocabulary sweep
//
// ⚠ §3 answers `GET /api/my-stats/*` from a MOCK wherever it pins a figure: the
// arithmetic is §1's, the SELECTs are §2's, and a screen measured on whatever the
// gate DB happens to hold proves neither.
import { test, expect, request as playwrightRequest } from '@playwright/test'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ADMIN_PASSWORD, FRIENDS_PASSWORD } from '../fixtures.js'
import { makeAdmin } from '../helpers/admin.js'
import { ackExplainer, drawer, expectLanding, menuGo, openMenu } from '../helpers/portal.js'
import { MY_STATS_NEW_BADGE } from '../helpers/features.js'
import { collectAllCopy, collectAppCopy, collectMarkedData } from '../helpers/copy-sweep.js'
import { BANNED } from '../helpers/vocabulary.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../..')
const HELPER = resolve(REPO, 'backend/src/helpers/my-stats.js')
const LIB = resolve(REPO, 'frontend/src/lib/my-stats.js')
const PLURAL = resolve(REPO, 'frontend/src/lib/plural.js')
const ROUTE = resolve(REPO, 'backend/src/routes/my-stats.js')
const ROUTER = resolve(REPO, 'frontend/src/router.js')
const BACKEND_SRC = resolve(REPO, 'backend/src')

const BASE_URL = process.env.BASE_URL || 'http://localhost:3997'
const TIMEOUT = 20_000

/** The payload's top-level keys — CLOSED: a new one is a spec change (23 §API). */
const PAYLOAD_KEYS = [
  'avg_grams', 'avg_total', 'biggest', 'circle', 'coffees', 'goriffee_total', 'grams', 'orders_count', 'packeta',
  'roasteries', 'rounds', 'rounds_count', 'since', 'streak', 'total', 'types',
]

/** `//` comments BEFORE `/* *\/` ones (CLAUDE.md: a `@/x/*` in a line comment opens a fake block). */
function stripComments(src) {
  return src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
}

// ══════════════════════════════════════════════════════════════════════════════
// §1 — the pure homes
// ══════════════════════════════════════════════════════════════════════════════
test.describe('§1 the pure homes of the figures', () => {
  let H = null
  let L = null
  let P = null

  test.beforeAll(async () => {
    H = await import(pathToFileURL(HELPER).href)
    L = await import(pathToFileURL(LIB).href)
    P = await import(pathToFileURL(PLURAL).href)
  })

  // Synthetic rows, in the shape `routes/my-stats.js` SELECTs them.
  const cyc = (id, over = {}) => ({
    id, name: `Goriffee ${id}`, type: 'coffee', status: 'completed', created_at: `2026-0${id}-01 10:00:00`, ...over,
  })
  const ord = (id, cycleId, over = {}) => ({
    id, cycle_id: cycleId, status: 'submitted', total: 10, delivery_fee: 0,
    submitted_at: null, created_at: `2026-0${cycleId}-05 09:00:00`, ...over,
  })
  const line = (orderId, over = {}) => ({
    order_id: orderId, variant: '250g', quantity: 1, price: 10, coffee_id: null,
    product_name: 'Káva', product_purpose: 'Espresso', product_roastery: null, ...over,
  })
  /** `ids` = the rounds (1..n) the friend ordered in; one 250 g line each. */
  const history = (n, ids) => ({
    cycles: Array.from({ length: n }, (_, i) => cyc(i + 1)),
    orders: ids.map((id) => ord(id, id)),
    lines: ids.map((id) => line(id)),
  })

  test('isStatsCycle: closed COFFEE orders only — never an open one, bakery or the placeholder', () => {
    expect(H.isStatsCycle(cyc(1))).toBe(true)
    expect(H.isStatsCycle(cyc(1, { status: 'locked' }))).toBe(true)
    expect(H.isStatsCycle(cyc(1, { type: null })), 'a pre-type row is a coffee one').toBe(true)
    expect(H.isStatsCycle(cyc(1, { status: 'open' }))).toBe(false)
    expect(H.isStatsCycle(cyc(1, { status: 'planned' }))).toBe(false)
    expect(H.isStatsCycle(cyc(1, { type: 'bakery' }))).toBe(false)
    expect(H.PLACEHOLDER_CYCLE).toBe('_placeholder')
    expect(H.isStatsCycle(cyc(1, { name: H.PLACEHOLDER_CYCLE }))).toBe(false)
  })

  test('lineGrams: every sold size in whole grams; anything unweighable is 0, never NaN', () => {
    expect(H.lineGrams('250g', 2)).toBe(500)
    expect(H.lineGrams('1kg', 1)).toBe(1000)
    expect(H.lineGrams('500g', 1)).toBe(500)
    expect(H.lineGrams('150g', 3)).toBe(450)
    expect(H.lineGrams('200g', 1)).toBe(200)
    expect(H.lineGrams('20pc5g', 1)).toBe(100)
    expect(H.lineGrams('8pc12g', 1)).toBe(96)
    for (const [variant, quantity] of [
      ['unit', 1], ['nonsense', 1], ['constructor', 1], ['250g', '2'], ['250g', NaN], ['250g', -1], ['250g', 0],
      [null, 1], [250, 1], [{}, 1],
    ]) {
      expect(H.lineGrams(variant, quantity), `${String(variant)} × ${String(quantity)}`).toBe(0)
    }
  })

  test('dateOnly: the day off the front of a timestamp, null for anything else', () => {
    expect(H.dateOnly('2026-08-03 10:11:12')).toBe('2026-08-03')
    expect(H.dateOnly('2026-08-03T10:11:12.000Z')).toBe('2026-08-03')
    expect(H.dateOnly('3. 8. 2026')).toBeNull()
    expect(H.dateOnly(null)).toBeNull()
    expect(H.dateOnly(20260803)).toBeNull()
  })

  test('no input at all ⇒ the closed, all-zero payload', () => {
    const s = H.computeMyStats()
    expect(Object.keys(s).sort()).toEqual(PAYLOAD_KEYS)
    expect(s).toEqual({
      orders_count: 0, rounds_count: 0, since: null, grams: 0, total: 0, goriffee_total: 0, avg_total: 0, avg_grams: 0,
      packeta: { count: 0, fee_total: 0, fee: null },
      streak: { current: 0, longest: 0 },
      biggest: null, rounds: [],
      coffees: { distinct: 0, items: [] },
      types: [], roasteries: [], circle: [],
    })
  })

  test('a friend with no order still gets the closed orders as an (all-missing) series', () => {
    const s = H.computeMyStats({ cycles: [cyc(1), cyc(2)] })
    expect(s.orders_count).toBe(0)
    expect(s.rounds_count, '„N z M" counts from the FIRST order — there is none').toBe(0)
    expect(s.rounds).toEqual([
      { cycle_id: 1, name: 'Goriffee 1', date: '2026-01-01', ordered: false, grams: 0, total: 0 },
      { cycle_id: 2, name: 'Goriffee 2', date: '2026-02-01', ordered: false, grams: 0, total: 0 },
    ])
    expect(s.since).toBeNull()
    expect(s.biggest).toBeNull()
  })

  test('what counts: a SUBMITTED order in a closed coffee order — not a draft, an open one, bakery or the placeholder', () => {
    const s = H.computeMyStats({
      cycles: [
        cyc(1), cyc(2, { status: 'open' }), cyc(3, { type: 'bakery' }),
        cyc(4, { name: '_placeholder' }), cyc(5, { status: 'locked', type: null }),
      ],
      orders: [
        ord(1, 1, { total: 12 }), ord(2, 1, { status: 'draft', total: 99 }), ord(3, 2, { total: 50 }),
        ord(4, 3, { total: 60 }), ord(5, 4, { total: 70 }), ord(6, 5, { total: 20 }),
      ],
      lines: [1, 2, 3, 4, 5, 6].map((id) => line(id)),
    })
    expect(s.rounds.map((r) => r.cycle_id)).toEqual([1, 5])
    expect(s.orders_count).toBe(2)
    expect(s.total).toBe(32)
    expect(s.grams).toBe(500)
    expect(s.rounds_count).toBe(2)
  })

  test('money is `orders.total`, ONCE per order; grams are summed in whole grams; the Packeta fee stays apart', () => {
    const s = H.computeMyStats({
      cycles: [cyc(1), cyc(2)],
      orders: [ord(1, 1, { total: 10.1, delivery_fee: 3.2 }), ord(2, 2, { total: 20.2 })],
      lines: [
        line(1, { variant: '150g' }), line(1, { variant: '200g' }), line(1, { variant: '1kg' }),
        line(2, { variant: '250g', quantity: 2 }),
      ],
    })
    expect(s.total, 'three lines of one order add its total once; 10.1 + 20.2 is rounded to cents').toBe(30.3)
    expect(s.grams).toBe(1850)
    expect(s.rounds.map((r) => [r.grams, r.total])).toEqual([[1350, 10.1], [500, 20.2]])
    expect(s.avg_total).toBe(15.15)
    expect(s.avg_grams).toBe(925)
    expect(s.packeta, 'the fee is never inside `total`').toEqual({ count: 1, fee_total: 3.2, fee: 3.2 })
  })

  test('isGoriffee / lineMoney: the e-shop comparison\'s two guards (UC-MS-007)', () => {
    for (const name of ['Goriffee', 'goriffee', ' GORIFFEE ']) expect(H.isGoriffee(name), name).toBe(true)
    for (const name of ['Robo', 'Goriffee & Robo', 'Goriffee2', '', null, undefined, 7, {}]) {
      expect(H.isGoriffee(name), String(name)).toBe(false)
    }
    expect(H.lineMoney(9.5, 2)).toBe(19)
    for (const [price, quantity] of [['9.5', 2], [9.5, '2'], [NaN, 1], [9.5, NaN], [-1, 2], [9.5, -2], [0, 1], [9.5, 0], [null, 1], [Infinity, 1]]) {
      expect(H.lineMoney(price, quantity), `${String(price)} × ${String(quantity)}`).toBe(0)
    }
  })

  test('goriffee_total: the snapshot price × quantity of Goriffee coffee only — Robo, a weightless line and an uncounted order are not in it', () => {
    const s = H.computeMyStats({
      cycles: [cyc(1), cyc(2), cyc(3, { status: 'open' })],
      orders: [ord(1, 1, { total: 70.4 }), ord(2, 2, { total: 30 }), ord(3, 3, { total: 99 }), ord(4, 2, { status: 'draft', total: 99 })],
      lines: [
        // No roastery anywhere ⇒ the default one, which IS Goriffee.
        line(1, { price: 11.1, quantity: 2 }),
        line(1, { price: 8.2, quantity: 1, product_roastery: 'goriffee' }),
        line(1, { price: 20, quantity: 2, product_roastery: 'Robo' }),
        // A unit-priced extra weighs nothing: it is not coffee, so it is not in the comparison.
        line(1, { price: 5, quantity: 1, variant: 'unit' }),
        line(2, { price: 15, quantity: 2, variant: '1kg' }),
        // An open order and a draft are not counted at all.
        line(3, { price: 99, quantity: 1 }),
        line(4, { price: 99, quantity: 1 }),
      ],
    })
    expect(s.total, 'the hero keeps every counted order\'s own total').toBe(100.4)
    expect(s.goriffee_total).toBe(60.4)
    // The „Pražiareň" breakdown is untouched: it still weighs Robo, the comparison alone leaves it out.
    expect(s.roasteries.find((r) => r.name === 'Robo')?.grams).toBe(500)
  })

  test('goriffee_total: the roastery is the one the card already resolves — the catalogue row wins over the product column; junk prices add nothing', () => {
    const catalog = [{ id: 7, name: 'Kenya AA', roastery: 'Robo' }, { id: 8, name: 'Brazil', roastery: 'Goriffee' }]
    const s = H.computeMyStats({
      cycles: [cyc(1)], orders: [ord(1, 1, { total: 50 })], catalog,
      lines: [
        line(1, { price: 12, coffee_id: 7, product_roastery: 'Goriffee' }),
        line(1, { price: 13, coffee_id: 8, product_roastery: 'Robo' }),
        line(1, { price: '14' }), line(1, { price: null }), line(1, { price: -3 }),
      ],
    })
    expect(s.goriffee_total).toBe(13)
    const robo = H.computeMyStats({ cycles: [cyc(1)], orders: [ord(1, 1)], lines: [line(1, { product_roastery: 'Robo' })] })
    expect(robo.goriffee_total, 'a Robo-only friend has no e-shop comparison').toBe(0)
  })

  test('eshopSaving: the price here is ESHOP_DISCOUNT_PCT % off the E-SHOP price, so the saving is paid × 30 / 70 — in whole cents', () => {
    expect(L.ESHOP_DISCOUNT_PCT).toBe(30)
    expect(L.ESHOP_MARKUP_PCT, 'the „30 % dearer" reading is retired with its name (PO 2026-11-15)').toBeUndefined()
    expect(L.eshopSaving(223.27)).toBe(95.69)
    // 100 EUR paid = 70 % of 142.86 EUR in the e-shop: 42.86 saved, NOT 30.
    expect(L.eshopSaving(100)).toBe(42.86)
    expect(L.eshopSaving(70), 'the round case: 100 EUR in the e-shop').toBe(30)
    expect(L.eshopSaving(0.1)).toBe(0.04)
    expect(L.eshopSaving(162.4)).toBe(69.6)
    expect(L.eshopSaving('10')).toBe(4.29)
    for (const junk of [0, -5, NaN, null, undefined, 'abc', {}, Infinity]) {
      expect(L.eshopSaving(junk), String(junk)).toBe(0)
    }
  })

  test('a non-numeric total is 0, never NaN on the screen', () => {
    const s = H.computeMyStats({ cycles: [cyc(1)], orders: [ord(1, 1, { total: null, delivery_fee: '3' })], lines: [line(1)] })
    expect(s.orders_count).toBe(1)
    expect(s.total).toBe(0)
    expect(s.packeta.count).toBe(0)
  })

  test('an order with no line, or only junk quantities, ordered nothing; a weightless line still counts as an order', () => {
    const empty = H.computeMyStats({ cycles: [cyc(1)], orders: [ord(1, 1)], lines: [] })
    expect(empty.orders_count).toBe(0)
    expect(empty.total).toBe(0)

    const junk = H.computeMyStats({
      cycles: [cyc(1)], orders: [ord(1, 1)],
      lines: [line(1, { quantity: 0 }), line(1, { quantity: -2 }), line(1, { quantity: '2' }), line(1, { quantity: NaN })],
    })
    expect(junk.orders_count).toBe(0)
    expect(junk.rounds[0].ordered).toBe(false)

    const unit = H.computeMyStats({ cycles: [cyc(1)], orders: [ord(1, 1, { total: 7 })], lines: [line(1, { variant: 'unit' })] })
    expect(unit.orders_count, 'a unit-priced line is an order').toBe(1)
    expect(unit.total).toBe(7)
    expect(unit.grams).toBe(0)
    expect(unit.coffees).toEqual({ distinct: 0, items: [] })
    expect(unit.types).toEqual([])
    expect(unit.roasteries).toEqual([])
  })

  test('„N z M": M starts at the friend\'s FIRST order and counts every closed order since', () => {
    const s = H.computeMyStats(history(5, [2, 4]))
    expect(s.orders_count).toBe(2)
    expect(s.rounds_count, 'order 1 was before the friend joined; 3 and 5 were skipped').toBe(4)
    expect(s.rounds.map((r) => r.ordered)).toEqual([false, true, false, true, false])
    expect(H.computeMyStats(history(5, [1, 2, 3, 4, 5])).rounds_count).toBe(5)
  })

  test('the series is oldest → newest by `created_at`, then id — whatever order the rows arrive in', () => {
    const s = H.computeMyStats({
      cycles: [
        cyc(3, { created_at: '2026-02-01 10:00:00' }), cyc(9, { created_at: '2026-01-01 10:00:00' }),
        cyc(2, { created_at: '2026-02-01 10:00:00' }), cyc(1, { created_at: '2026-03-01 10:00:00' }),
      ],
    })
    expect(s.rounds.map((r) => r.cycle_id)).toEqual([9, 2, 3, 1])
  })

  test('streak: `longest` is the best run, `current` the run that reaches the NEWEST closed order', () => {
    expect(H.computeMyStats(history(5, [3, 4, 5])).streak).toEqual({ current: 3, longest: 3 })
    expect(H.computeMyStats(history(5, [1, 2, 4])).streak).toEqual({ current: 0, longest: 2 })
    expect(H.computeMyStats(history(5, [1, 2, 5])).streak).toEqual({ current: 1, longest: 2 })
    expect(H.computeMyStats(history(3, [])).streak).toEqual({ current: 0, longest: 0 })
  })

  test('biggest: by money; a tie goes to the NEWER order; its closed shape', () => {
    const s = H.computeMyStats({
      cycles: [cyc(1), cyc(2), cyc(3)],
      orders: [ord(1, 1, { total: 40 }), ord(2, 2, { total: 55.5 }), ord(3, 3, { total: 55.5 })],
      lines: [line(1), line(2, { variant: '1kg' }), line(3, { variant: '500g' })],
    })
    expect(s.biggest).toEqual({ cycle_id: 3, name: 'Goriffee 3', date: '2026-03-01', total: 55.5, grams: 500 })
  })

  test('since: the day of the EARLIEST counted order — `submitted_at`, else `created_at`', () => {
    const s = H.computeMyStats({
      cycles: [cyc(1), cyc(2)],
      orders: [
        ord(1, 2, { submitted_at: '2026-03-04 10:00:00', created_at: '2026-03-01 08:00:00' }),
        ord(2, 1, { submitted_at: null, created_at: '2026-02-10 08:00:00' }),
      ],
      lines: [line(1), line(2)],
    })
    expect(s.since).toBe('2026-02-10')
    const one = H.computeMyStats({
      cycles: [cyc(1)],
      orders: [ord(1, 1, { submitted_at: '2026-03-04 10:00:00', created_at: '2026-03-01 08:00:00' })],
      lines: [line(1)],
    })
    expect(one.since, '`submitted_at` wins over `created_at`').toBe('2026-03-04')
  })

  test('packeta: `fee` is the one fee every such order paid, null once they differ', () => {
    const base = { cycles: [cyc(1), cyc(2), cyc(3)], lines: [line(1), line(2), line(3)] }
    const same = H.computeMyStats({
      ...base, orders: [ord(1, 1, { delivery_fee: 3.2 }), ord(2, 2), ord(3, 3, { delivery_fee: 3.2 })],
    })
    expect(same.packeta).toEqual({ count: 2, fee_total: 6.4, fee: 3.2 })
    expect(same.total, 'and `total` is still the goods alone').toBe(30)
    const mixed = H.computeMyStats({
      ...base, orders: [ord(1, 1, { delivery_fee: 3.2 }), ord(2, 2, { delivery_fee: 3.5 }), ord(3, 3)],
    })
    expect(mixed.packeta).toEqual({ count: 2, fee_total: 6.7, fee: null })
  })

  // One catalogue, one history — read by the three tests below.
  const CATALOG = [
    { id: 1, name: 'Brazil Caramelo Medium', purpose: 'Espresso', roastery: 'Goriffee' },
    { id: 2, name: 'Brazil Caramelo Dark', purpose: 'Espresso', roastery: null },
    { id: 3, name: 'Ethiopia Guji', purpose: 'Filter', roastery: 'Robo' },
    { id: 4, name: 'Čaj Zelený', purpose: 'Čaj', roastery: null },
  ]
  const coffeeHistory = () => ({
    cycles: [cyc(1), cyc(2)],
    orders: [ord(1, 1), ord(2, 2)],
    catalog: CATALOG,
    lines: [
      line(1, { coffee_id: 1, variant: '250g', quantity: 2 }),
      line(1, { coffee_id: 2, variant: '1kg' }),
      line(1, { coffee_id: 3, variant: '250g' }),
      line(2, { coffee_id: 1, variant: '250g' }),
      line(2, { coffee_id: 4, variant: '200g', product_roastery: 'Čajovňa' }),
      // No catalogue row at all: named and typed by the order line's own snapshot.
      line(2, { product_name: 'Kenya AA', product_purpose: 'Espresso', variant: '500g' }),
      line(2, { product_name: 'Bez účelu', product_purpose: null, variant: '150g' }),
    ],
  })

  test('coffees: Caramelo roasts merge (module 22\'s rule), `orders_count` = distinct orders, unranked lines keep their own name and type', () => {
    const s = H.computeMyStats(coffeeHistory())
    expect(s.coffees.distinct).toBe(5)
    expect(s.coffees.items).toEqual([
      { name: 'Brazil Caramelo', note: 'Všetky praženia spolu', type_key: 'espresso', type_label: 'Espresso', grams: 1750, orders_count: 2 },
      { name: 'Kenya AA', note: null, type_key: 'other:espresso', type_label: 'Espresso', grams: 500, orders_count: 1 },
      { name: 'Ethiopia Guji', note: null, type_key: 'filter', type_label: 'Filter', grams: 250, orders_count: 1 },
      { name: 'Čaj Zelený', note: null, type_key: 'other:caj', type_label: 'Čaj', grams: 200, orders_count: 1 },
      { name: 'Bez účelu', note: null, type_key: 'other:', type_label: H.OTHER_TYPE_LABEL, grams: 150, orders_count: 1 },
    ])
    expect(H.OTHER_TYPE_LABEL).toBe('Ostatné')
  })

  test('coffees sort: grams, then orders, then the name in SLOVAK order (Č before D)', () => {
    const s = H.computeMyStats({
      cycles: [cyc(1), cyc(2)], orders: [ord(1, 1), ord(2, 2)],
      lines: [
        line(1, { product_name: 'Dobrá' }), line(1, { product_name: 'Čierna' }),
        line(1, { product_name: 'Dvakrát' }), line(2, { product_name: 'Dvakrát', variant: '150g' }),
        line(2, { product_name: 'Raz', variant: '200g' }), line(2, { product_name: 'Raz', variant: '200g' }),
      ],
    })
    expect(s.coffees.items.map((c) => [c.name, c.grams, c.orders_count])).toEqual([
      ['Dvakrát', 400, 2], ['Raz', 400, 1], ['Čierna', 250, 1], ['Dobrá', 250, 1],
    ])
  })

  test('types and roasteries: shares of the friend\'s own weight (one decimal); roastery = catalogue, else the line, else „Goriffee"', () => {
    const s = H.computeMyStats(coffeeHistory())
    expect(s.grams).toBe(2850)
    expect(s.types).toEqual([
      { key: 'espresso', label: 'Espresso', grams: 1750, share: 61.4 },
      { key: 'other:espresso', label: 'Espresso', grams: 500, share: 17.5 },
      { key: 'filter', label: 'Filter', grams: 250, share: 8.8 },
      { key: 'other:caj', label: 'Čaj', grams: 200, share: 7 },
      { key: 'other:', label: 'Ostatné', grams: 150, share: 5.3 },
    ])
    expect(H.DEFAULT_ROASTERY).toBe('Goriffee')
    expect(s.roasteries).toEqual([
      { name: 'Goriffee', grams: 2400 }, { name: 'Robo', grams: 250 }, { name: 'Čajovňa', grams: 200 },
    ])
  })

  test('circle: module 22\'s ranking cut to its Top N, `tasted` by TYPE and name, no weight or money about anyone else', () => {
    const ranking = {
      types: [
        { key: 'espresso', label: 'Espresso', top: 2, orders_count: 9, items: [
          { rank: 1, tied: false, name: 'Brazil Caramelo', note: 'Všetky praženia spolu', share: 40, grams: 99_000, offered: 8 },
          // The friend's „Kenya AA" line had NO catalogue row — an unranked line is not a taste of the ranked coffee.
          { rank: 2, tied: true, name: 'Kenya AA', note: null, share: 20 },
          { rank: 2, tied: true, name: 'Third', note: null, share: 20 },
        ] },
        { key: 'filter', label: 'Filter', top: 5, items: [
          // Tasted as an ESPRESSO only — the filter entry of the same name is not tasted.
          { rank: 1, name: 'Brazil Caramelo', share: 50 },
          { rank: 2, name: 'Ethiopia Guji', share: 30 },
        ] },
        { key: 'capsules', label: 'Kapsule', top: 3, items: [] },
      ],
    }
    const s = H.computeMyStats({ ...coffeeHistory(), ranking })
    expect(s.circle).toEqual([
      { key: 'espresso', label: 'Espresso', top: 2, tasted_count: 1, items: [
        { rank: 1, tied: false, name: 'Brazil Caramelo', note: 'Všetky praženia spolu', share: 40, tasted: true },
        { rank: 2, tied: true, name: 'Kenya AA', note: null, share: 20, tasted: false },
      ] },
      { key: 'filter', label: 'Filter', top: 5, tasted_count: 1, items: [
        { rank: 1, tied: false, name: 'Brazil Caramelo', note: null, share: 50, tasted: false },
        { rank: 2, tied: false, name: 'Ethiopia Guji', note: null, share: 30, tasted: true },
      ] },
    ])
    // D11 (module 22): the closed key sets — nothing but a share and a rank about the circle.
    expect(Object.keys(s.circle[0]).sort()).toEqual(['items', 'key', 'label', 'tasted_count', 'top'])
    expect(Object.keys(s.circle[0].items[0]).sort()).toEqual(['name', 'note', 'rank', 'share', 'tasted', 'tied'])

    expect(H.computeMyStats({ ...coffeeHistory(), ranking: null }).circle).toEqual([])
    const six = { types: [{ key: 'espresso', label: 'Espresso', items: Array.from({ length: 6 }, (_, i) => ({ rank: i + 1, name: `K${i}`, share: 10 })) }] }
    expect(H.computeMyStats({ ranking: six }).circle[0].items, 'a missing `top` is 5').toHaveLength(5)
  })

  test('frontend lib — packs are 250 g equivalents, „≈" whenever the division leaves a remainder', () => {
    expect(L.PACK_GRAMS).toBe(250)
    expect(L.packsOf(1000)).toEqual({ count: 4, exact: true })
    expect(L.packsOf(11950)).toEqual({ count: 48, exact: false })
    expect(L.packsCount(11950)).toBe('≈ 48')
    expect(L.packsCount(1000)).toBe('4')
    expect(L.packsLabel(500)).toBe('2 × 250 g')
    expect(L.packsLabel(200), 'one 200 g pack is about one standard pack').toBe('≈ 1 × 250 g')
    expect(L.packsLabel(1350)).toBe('≈ 5 × 250 g')
    for (const junk of [0, -5, NaN, 'abc', null, undefined]) {
      expect(L.packsOf(junk), String(junk)).toEqual({ count: 0, exact: true })
    }
  })

  test('frontend lib — the cup estimate is 18 g a cup BY DEFAULT, rounded to tens (whole cups under ten)', () => {
    // ⚠ SANCTIONED EDIT (23 §UC-MS-006, PO 2026-11-14): `CUP_GRAMS` became
    // `DEFAULT_CUP_GRAMS` — the dose is now the friend's own setting, and 18 g is only
    // what a friend who never chose one gets. Every figure below is unchanged.
    expect(L.CUP_GRAMS, 'the fixed constant is gone, not kept beside the default').toBeUndefined()
    expect(L.DEFAULT_CUP_GRAMS).toBe(18)
    expect(L.cupsEstimate(11950)).toBe(660)
    expect(L.cupsEstimate(1700)).toBe(90)
    expect(L.cupsEstimate(180)).toBe(10)
    expect(L.cupsEstimate(170)).toBe(9)
    expect(L.cupsEstimate(100)).toBe(6)
    for (const junk of [0, -1, NaN, 'x', null]) expect(L.cupsEstimate(junk), String(junk)).toBe(0)
  })

  test('frontend lib — the cup estimate divides by the friend\'s OWN dose; anything that is not one is the default', () => {
    // The complaint this exists for: 6.25 kg read „≈ 350" at 18 g, „closer to 400" at 15 g.
    expect(L.cupsEstimate(6250)).toBe(350)
    expect(L.cupsEstimate(6250, 18)).toBe(350)
    expect(L.cupsEstimate(6250, 15)).toBe(420)
    expect(L.cupsEstimate(6250, 7)).toBe(890)
    expect(L.cupsEstimate(6250, 30)).toBe(210)
    expect(L.cupsEstimate(100, 15), 'under ten cups: whole cups').toBe(7)
    for (const junk of [0, -1, NaN, 'x', null]) expect(L.cupsEstimate(junk, 15), String(junk)).toBe(0)

    for (const own of [5, 7, 15, 18, 22, 30]) expect(L.cupGramsOf(own), String(own)).toBe(own)
    // Never chosen (NULL), not hydrated yet (undefined), out of bounds, not whole, not
    // a number: all the default — so the card can never divide by zero or by a string.
    for (const junk of [null, undefined, 0, 4, 31, -15, 15.5, NaN, Infinity, '15', true, [15], {}]) {
      expect(L.cupGramsOf(junk), JSON.stringify(junk) ?? String(junk)).toBe(18)
      expect(L.cupsEstimate(6250, junk), JSON.stringify(junk) ?? String(junk)).toBe(350)
    }
  })

  test('the dose\'s bounds: the frontend mirrors EQUAL the server\'s, the default sits inside them — and the server knows no default', () => {
    expect(H.CUP_GRAMS_MIN).toBe(5)
    expect(H.CUP_GRAMS_MAX).toBe(30)
    expect(L.MIN_CUP_GRAMS, 'frontend MIN mirrors the server').toBe(H.CUP_GRAMS_MIN)
    expect(L.MAX_CUP_GRAMS, 'frontend MAX mirrors the server').toBe(H.CUP_GRAMS_MAX)
    expect(L.DEFAULT_CUP_GRAMS).toBeGreaterThanOrEqual(L.MIN_CUP_GRAMS)
    expect(L.DEFAULT_CUP_GRAMS).toBeLessThanOrEqual(L.MAX_CUP_GRAMS)
    // The default has ONE home, the frontend lib: NULL in the column means „the
    // default", so changing it never touches a row.
    expect(Object.keys(H).filter((k) => /cup/i.test(k)).sort()).toEqual(['CUP_GRAMS_MAX', 'CUP_GRAMS_MIN', 'parseCupGrams'])
  })

  test('parseCupGrams: absent ⇒ untouched, null ⇒ back to the default, a whole NUMBER in bounds ⇒ written, anything else ⇒ the one refusal', () => {
    for (const body of [{}, { name: 'x' }, undefined, null, 'abc', 7, true]) {
      expect(H.parseCupGrams(body), JSON.stringify(body) ?? 'undefined').toEqual({ value: undefined })
    }
    // An inherited key is not the friend's key.
    expect(H.parseCupGrams(Object.create({ cup_grams: 15 }))).toEqual({ value: undefined })
    expect(H.parseCupGrams({ cup_grams: null })).toEqual({ value: null })
    for (const ok of [5, 6, 15, 18, 29, 30]) expect(H.parseCupGrams({ cup_grams: ok }), String(ok)).toEqual({ value: ok })

    const refusal = { error: 'Gramáž na jednu šálku musí byť celé číslo od 5 do 30 g', field: 'cup_grams' }
    for (const bad of [4, 31, 0, -15, 15.5, NaN, Infinity, '15', '', 'abc', true, false, [15], [], {}, { g: 15 }]) {
      const got = H.parseCupGrams({ cup_grams: bad })
      expect(got, JSON.stringify(bad) ?? String(bad)).toEqual(refusal)
      expect('value' in got, 'a refusal carries no value to write').toBe(false)
    }
    // Each refusal is its own object — a caller mutating one cannot poison the next.
    expect(H.parseCupGrams({ cup_grams: 99 })).not.toBe(H.parseCupGrams({ cup_grams: 99 }))
  })

  test('SOURCE: `friends.cup_grams` has ONE writer in backend/src — the friend\'s own profile PATCH', () => {
    const files = []
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === 'uploads') continue
        const full = resolve(dir, e.name)
        if (e.isDirectory()) walk(full)
        else if (e.name.endsWith('.js')) files.push(full)
      }
    }
    walk(BACKEND_SRC)
    expect(files.length, 'the walk really read the backend').toBeGreaterThan(40)

    const writers = []
    const mentions = []
    for (const file of files) {
      const raw = readFileSync(file, 'utf8')
      const code = stripComments(raw)
      const rel = file.slice(BACKEND_SRC.length + 1)
      if (/cup_grams/.test(code)) mentions.push(rel)
      // An assignment in SQL (`SET cup_grams = ?`, `cup_grams = excluded…`) or a column
      // list of an INSERT INTO friends that names it.
      const sets = code.match(/cup_grams\s*=(?!=)/g) || []
      const inserts = (code.match(/INSERT INTO friends\s*\([^)]*\)/g) || []).filter((m) => /cup_grams/.test(m))
      for (let i = 0; i < sets.length + inserts.length; i += 1) writers.push(rel)
    }
    expect(writers, 'every statement that writes the column').toEqual(['routes/friends.js'])
    // …and nothing else even reads it by name: the profile GET is `SELECT *`, the
    // statistics route never joins it (the card takes it from the hydrated friend).
    expect(mentions.sort()).toEqual(['db/schema.js', 'helpers/my-stats.js', 'routes/friends.js'])
    expect(stripComments(readFileSync(ROUTE, 'utf8')), 'the statistics route does not publish the dose').not.toMatch(/cup/i)
  })

  test('frontend lib — a bar\'s label is the month in the NAME (any case form), else the short date; its year likewise', () => {
    expect(L.roundShortLabel('Goriffee August 2026', '2026-07-28')).toBe('Aug')
    expect(L.roundShortLabel('147 September 2026', null)).toBe('Sep')
    expect(L.roundShortLabel('Goriffee Máj 26', '2026-04-24')).toBe('Máj')
    expect(L.roundShortLabel('Objednávka v marci', null)).toBe('Mar')
    expect(L.roundShortLabel('Goriffee Marec 2026', null)).toBe('Mar')
    expect(L.roundShortLabel('Jún', null)).toBe('Jún')
    expect(L.roundShortLabel('Júl', null)).toBe('Júl')
    expect(L.roundShortLabel('FEBRUÁR 2026', null)).toBe('Feb')
    expect(L.roundShortLabel('Goriffee 12', '2026-04-24 10:00:00')).toBe('24. 4.')
    expect(L.roundShortLabel('Goriffee 12', null)).toBe('')
    expect(L.roundShortLabel(null, undefined)).toBe('')

    expect(L.roundYear('Goriffee Jún 2026', '2025-12-30'), 'the year in the name wins').toBe(2026)
    expect(L.roundYear('Goriffee Máj 26', '2026-04-24')).toBe(2026)
    expect(L.roundYear('Objednávka 120261', '2025-01-01'), 'a longer number is not a year').toBe(2025)
    expect(L.roundYear('Bez roka', null)).toBe(0)
  })

  test('frontend lib — shares print with a Slovak comma; the tabs map to `?tab=` and back', () => {
    expect(L.fmtShare(66.5)).toBe('66,5 %')
    expect(L.fmtShare(100)).toBe('100,0 %')
    expect(L.fmtShare(NaN)).toBe('0,0 %')
    expect(L.fmtShare('x')).toBe('0,0 %')

    expect(L.STATS_TABS.map((t) => [t.key, t.label, t.query])).toEqual([
      ['orders', 'Objednávky', null], ['coffees', 'Moje kávy', 'kavy'], ['time', 'V čase', 'v-case'],
    ])
    expect(L.tabFromQuery('kavy')).toBe('coffees')
    expect(L.tabFromQuery('v-case')).toBe('time')
    for (const other of [undefined, null, '', 'nonsense', 'orders', ['kavy', 'v-case']]) {
      expect(L.tabFromQuery(other), JSON.stringify(other)).toBe('orders')
    }
    expect(L.queryOfTab('orders')).toBeNull()
    expect(L.queryOfTab('coffees')).toBe('kavy')
    expect(L.queryOfTab('time')).toBe('v-case')
    expect(L.queryOfTab('nonsense')).toBeNull()
  })

  test('plural.js — the three forms the view needs', () => {
    expect([1, 2, 4, 5, 22].map(P.coffeesLabel)).toEqual(['1 káva', '2 kávy', '4 kávy', '5 káv', '22 káv'])
    expect([1, 3, 5, 22].map(P.distinctCoffeesWord)).toEqual(['rôzna káva', 'rôzne kávy', 'rôznych káv', 'rôznych káv'])
    expect([1, 2, 8].map(P.ordersLocativeLabel)).toEqual(['v 1 objednávke', 'v 2 objednávkach', 'v 8 objednávkach'])
  })

  test('SOURCE: the route only SELECTs — no guest table, no status/type predicate — and there is no new friend route', () => {
    const raw = readFileSync(ROUTE, 'utf8')
    const code = stripComments(raw)
    // Readability gate: the strip left the handler standing.
    expect(code.length).toBeGreaterThan(raw.length / 4)
    expect(code).toContain('requireFriendOwner')
    expect(code).toContain('computeMyStats')
    expect(code, 'per-friend figures never include guests').not.toMatch(/guest/i)
    expect(code, 'which rows count is the helper\'s rule, not a WHERE').not.toMatch(/status\s*(=|IN|<>|!=)/i)
    expect(code).not.toMatch(/\btype\s*(=|IN|<>|!=|IS)/i)
    expect(code.match(/\brouter\.(get|post|put|patch|delete)\(/g), 'one read, nothing else').toEqual(['router.get('])

    // PO 2026-11-14: tabs inside „Moje objednávky", never a route (or a menu row) of their own.
    const router = stripComments(readFileSync(ROUTER, 'utf8'))
    expect(router).toContain('/moje-objednavky')
    expect(router).not.toMatch(/statist|moje-kavy|v-case/i)
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// §2 — GET /api/my-stats/:friendId
// ══════════════════════════════════════════════════════════════════════════════
test.describe('§2 GET /api/my-stats/:friendId', () => {
  const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  let ctx = null
  let adminToken = ''
  const admin = makeAdmin({ ctx: () => ctx, token: () => adminToken, adopt: (t) => { adminToken = t }, timeout: TIMEOUT })
  let friend = null
  let other = null
  let coffee = null
  const createdCycles = []
  let seq = 0

  async function makeFriend() {
    seq += 1
    const username = `ms${seq}_${uniq}`.slice(0, 30)
    const created = await admin('/api/friends', { method: 'post', data: { name: `Štatistik ${seq} ${uniq}`, phone: '0900 000 231' } })
    expect(created.status(), 'friend create').toBe(201)
    const f = await created.json()
    expect((await admin(`/api/friends/${f.id}/admin-username`, { method: 'put', data: { username } })).status()).toBe(200)
    expect((await admin(`/api/friends/${f.id}/reset-password`, { method: 'put', data: { password: 'initPass1' } })).status()).toBe(200)
    const login = await ctx.post('/api/friends/auth', { data: { username, password: 'initPass1' } })
    expect(login.status(), 'friend login').toBe(200)
    const body = await login.json()
    const chg = await ctx.put(`/api/friends/${f.id}/change-password`, {
      headers: { Authorization: `Bearer ${body.token}` },
      data: { currentPassword: 'initPass1', newPassword: 'ownPass1' },
    })
    expect(chg.status(), 'forced change').toBe(200)
    const token = (await chg.json()).token || body.token
    return { id: f.id, auth: { Authorization: `Bearer ${token}` } }
  }

  async function stats(who = friend) {
    const res = await ctx.get(`/api/my-stats/${who.id}`, { headers: who.auth })
    expect(res.status(), 'GET /api/my-stats').toBe(200)
    return res.json()
  }

  test.beforeAll(async () => {
    ctx = await playwrightRequest.newContext({ baseURL: BASE_URL, timeout: TIMEOUT })
    const login = await ctx.post('/api/admin/login', { data: { password: ADMIN_PASSWORD } })
    expect(login.status(), 'admin login').toBe(200)
    adminToken = (await login.json()).token
    friend = await makeFriend()
    other = await makeFriend()
    const made = await admin('/api/coffee-products', {
      method: 'post', data: { name: `E2E Štatistika ${uniq}`, purpose: 'Espresso', price_1kg: 20, price_250g: 6 },
    })
    expect(made.status(), 'coffee create').toBe(201)
    coffee = await made.json()
  })

  test.afterAll(async () => {
    for (const id of createdCycles) await admin(`/api/cycles/${id}`, { method: 'delete' }).catch(() => {})
    if (coffee) await admin(`/api/coffee-products/${coffee.id}`, { method: 'delete' }).catch(() => {})
    await ctx?.dispose()
  })

  test('identity: anonymous, an admin token alone and a dead Bearer are 401; ANOTHER friend\'s Bearer is 403', async () => {
    const path = `/api/my-stats/${friend.id}`
    expect((await ctx.get(path)).status(), 'anonymous').toBe(401)
    expect((await ctx.get(path, { headers: { 'X-Admin-Token': adminToken } })).status(), 'an admin is not a friend').toBe(401)
    // Non-vacuity: that token IS a live admin token.
    expect((await admin('/api/cycles')).status()).toBe(200)
    expect((await ctx.get(path, { headers: { Authorization: `Bearer ${'0'.repeat(64)}` } })).status(), 'dead Bearer').toBe(401)

    const foreign = await ctx.get(path, { headers: other.auth })
    expect(foreign.status(), 'another friend\'s session').toBe(403)
    expect(Object.keys(await foreign.json()), 'a refusal carries no figure').toEqual(['error'])
    // …and the refusal comes BEFORE the row lookup: an unknown id is no oracle for a stranger.
    expect((await ctx.get('/api/my-stats/99999999', { headers: other.auth })).status()).toBe(403)
    expect((await ctx.get('/api/my-stats/abc', { headers: other.auth })).status()).toBe(403)
  })

  test('the shared password (legacy mode) reads any friend; an unknown or unbindable id is 404, never 500', async () => {
    const mode = await (await ctx.get('/api/friends/auth-mode')).json()
    test.skip(mode.authMode !== 'legacy', 'the shared password is retired in modern mode')
    const shared = { 'X-Friends-Password': FRIENDS_PASSWORD }
    expect((await ctx.get(`/api/my-stats/${friend.id}`, { headers: shared })).status()).toBe(200)
    for (const id of ['99999999', 'abc', '1.5', '%20']) {
      const res = await ctx.get(`/api/my-stats/${id}`, { headers: shared })
      expect(res.status(), `id ${id}`).toBe(404)
      expect(await res.json()).toEqual({ error: 'Priateľ nebol nájdený' })
    }
  })

  test('the dose (UC-MS-006): NULL until chosen; the friend\'s OWN profile PATCH writes a whole number in 5–30, refuses the rest with the row untouched, and `null` goes back to the default', async () => {
    const profilePath = `/api/friends/${friend.id}/profile`
    const read = async (who = friend) => {
      const res = await ctx.get(`/api/friends/${who.id}/profile`, { headers: who.auth })
      expect(res.status(), 'GET profile').toBe(200)
      return res.json()
    }
    const patch = (data, who = friend) => ctx.patch(profilePath, { headers: who.auth, data })

    // Never chosen: the KEY is published and it is null — no back-fill, no stored default.
    const before = await read()
    expect(Object.prototype.hasOwnProperty.call(before, 'cup_grams'), 'the profile publishes the key').toBe(true)
    expect(before.cup_grams).toBeNull()

    // The dose alone is a whole PATCH — no name, no contact field beside it.
    const set = await patch({ cup_grams: 15 })
    expect(set.status(), 'own dose').toBe(200)
    const answer = await set.json()
    expect(answer.cup_grams, 'the answer the portal merges into its friend').toBe(15)
    expect(answer.name, 'nothing else moved').toBe(before.name)
    expect((await read()).cup_grams).toBe(15)

    // Every shape that is not a whole number in bounds: 400 with the field, never a 500 —
    // and the row is read back each time.
    for (const bad of [4, 31, 0, -15, 15.5, '15', '', 'abc', true, false, [15], [], {}, { g: 15 }]) {
      const res = await patch({ cup_grams: bad })
      expect(res.status(), `cup_grams ${JSON.stringify(bad)}`).toBe(400)
      expect(await res.json(), `cup_grams ${JSON.stringify(bad)}`).toEqual({
        error: 'Gramáž na jednu šálku musí byť celé číslo od 5 do 30 g', field: 'cup_grams',
      })
      expect((await read()).cup_grams, `still 15 after ${JSON.stringify(bad)}`).toBe(15)
    }

    // A refused dose refuses the WHOLE PATCH: the valid name beside it is not written.
    const mixed = await patch({ name: `Premenovaný ${uniq}`, cup_grams: 99 })
    expect(mixed.status()).toBe(400)
    const afterMixed = await read()
    expect(afterMixed.name, 'the name beside a refused dose').toBe(before.name)
    expect(afterMixed.cup_grams).toBe(15)

    // An ABSENT key is not a clear: another field's save leaves the dose alone.
    const other1 = await patch({ packeta_address: 'Z-BOX Testovacia 1' })
    expect(other1.status()).toBe(200)
    expect((await other1.json()).cup_grams, 'the answer still carries it').toBe(15)
    expect((await read()).cup_grams).toBe(15)

    // Both bounds are inside the range.
    for (const edge of [5, 30]) {
      expect((await patch({ cup_grams: edge })).status(), `edge ${edge}`).toBe(200)
      expect((await read()).cup_grams).toBe(edge)
    }

    // Identity: another friend's session, an admin token alone and nobody at all write nothing.
    expect((await patch({ cup_grams: 12 }, other)).status(), 'another friend').toBe(403)
    expect((await ctx.patch(profilePath, { headers: { 'X-Admin-Token': adminToken }, data: { cup_grams: 12 } })).status(), 'an admin is not the friend').toBe(401)
    expect((await ctx.patch(profilePath, { data: { cup_grams: 12 } })).status(), 'anonymous').toBe(401)
    expect((await read()).cup_grams, 'none of them wrote').toBe(30)
    // …and the ADMIN's friend PATCH is not a second writer: it answers, the column stays.
    const adminPatch = await admin(`/api/friends/${friend.id}`, { method: 'patch', data: { name: before.name, cup_grams: 12 } })
    expect(adminPatch.status(), 'admin PATCH still answers').toBe(200)
    expect((await read()).cup_grams, 'the admin route does not write the dose').toBe(30)
    // The other friend's own row was never touched by any of the above.
    expect((await read(other)).cup_grams).toBeNull()

    // `null` = back to the default.
    const cleared = await patch({ cup_grams: null })
    expect(cleared.status()).toBe(200)
    expect((await cleared.json()).cup_grams).toBeNull()
    expect((await read()).cup_grams).toBeNull()

    // The statistics payload is the same for every dose: it carries no cups and no dose.
    const body = await stats()
    expect(Object.keys(body).filter((k) => /cup/i.test(k))).toEqual([])
  })

  test('a friend with no order: 200, `no-store`, the CLOSED payload — zeros, and every closed coffee order as a missing bar', async () => {
    const res = await ctx.get(`/api/my-stats/${friend.id}`, { headers: friend.auth })
    expect(res.status()).toBe(200)
    expect(res.headers()['cache-control']).toBe('no-store')
    const body = await res.json()
    expect(Object.keys(body).sort()).toEqual(PAYLOAD_KEYS)
    expect(body.orders_count).toBe(0)
    expect(body.rounds_count).toBe(0)
    expect(body.since).toBeNull()
    expect(body.grams).toBe(0)
    expect(body.total).toBe(0)
    expect(body.goriffee_total).toBe(0)
    expect(body.packeta).toEqual({ count: 0, fee_total: 0, fee: null })
    expect(body.streak).toEqual({ current: 0, longest: 0 })
    expect(body.biggest).toBeNull()
    expect(body.coffees).toEqual({ distinct: 0, items: [] })
    expect(body.types).toEqual([])
    expect(body.roasteries).toEqual([])

    // The template DB carries closed coffee orders: they are all there, none ordered.
    expect(body.rounds.length, 'the gate DB has closed coffee orders').toBeGreaterThan(0)
    expect(body.rounds.every((r) => r.ordered === false && r.grams === 0 && r.total === 0)).toBe(true)
    for (const r of body.rounds) expect(Object.keys(r).sort()).toEqual(['cycle_id', 'date', 'grams', 'name', 'ordered', 'total'])
    expect(body.rounds.some((r) => r.name === '_placeholder'), 'the placeholder is not an order').toBe(false)

    // The circle's Top N rides along (so the card can say „0 z N") and nothing is tasted.
    expect(Array.isArray(body.circle)).toBe(true)
    for (const t of body.circle) {
      expect(Object.keys(t).sort()).toEqual(['items', 'key', 'label', 'tasted_count', 'top'])
      expect(t.tasted_count).toBe(0)
      expect(t.items.length).toBeGreaterThan(0)
      expect(t.items.length).toBeLessThanOrEqual(t.top)
      for (const it of t.items) {
        expect(Object.keys(it).sort()).toEqual(['name', 'note', 'rank', 'share', 'tasted', 'tied'])
        expect(it.tasted).toBe(false)
      }
    }
  })

  test('live data: an order counts only once its coffee order is CLOSED — then the figures are that friend\'s, and nobody else\'s', async () => {
    const made = await admin('/api/cycles', {
      method: 'post',
      data: { name: `E2E Moja ${uniq}`, type: 'coffee', status: 'open', coffee_product_ids: [coffee.id] },
    })
    expect(made.status(), 'cycle create').toBe(201)
    const cycle = await made.json()
    createdCycles.push(cycle.id)
    const products = await (await ctx.get(`/api/products/cycle/${cycle.id}`)).json()
    const product = products.find((p) => p.source_coffee_product_id === coffee.id)
    expect(product, 'the catalogue coffee was snapshotted into the order').toBeTruthy()
    const put = await ctx.put(`/api/orders/cycle/${cycle.id}/friend/${friend.id}`, {
      headers: friend.auth,
      data: { items: [{ product_id: product.id, variant: '1kg', quantity: 5 }, { product_id: product.id, variant: '250g', quantity: 1 }] },
    })
    expect(put.status(), 'cart saved').toBe(200)
    const sub = await ctx.post(`/api/orders/cycle/${cycle.id}/friend/${friend.id}/submit`, { headers: friend.auth, data: {} })
    expect(sub.status(), 'order submitted').toBe(200)

    // OPEN: submitted, but not a closed order yet.
    const open = await stats()
    expect(open.orders_count).toBe(0)
    expect(open.rounds.some((r) => r.cycle_id === cycle.id), 'an open order is no bar').toBe(false)

    expect((await admin(`/api/cycles/${cycle.id}`, { method: 'patch', data: { status: 'locked' } })).status(), 'lock').toBe(200)

    const mine = await stats()
    expect(Object.keys(mine).sort()).toEqual(PAYLOAD_KEYS)
    expect(mine.orders_count).toBe(1)
    expect(mine.rounds_count).toBe(1)
    expect(mine.grams).toBe(5250)
    expect(mine.avg_grams).toBe(5250)
    expect(mine.streak).toEqual({ current: 1, longest: 1 })
    expect(mine.since).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(mine.packeta.count).toBe(0)

    // The money is the order's own total — what „Moje objednávky" prints for it.
    const feed = await (await ctx.get(`/api/friends/cycles?friendId=${friend.id}`, { headers: friend.auth })).json()
    const row = feed.find((c) => c.id === cycle.id)
    expect(row?.hasOrder, 'the history lists the same order').toBe(true)
    expect(row.orderTotal).toBeGreaterThan(0)
    expect(mine.total).toBe(row.orderTotal)
    expect(mine.avg_total).toBe(row.orderTotal)
    // The fixture's one product is a Goriffee coffee, so all of it is in the e-shop comparison.
    expect(mine.goriffee_total, 'the Goriffee half of an all-Goriffee order is the whole order').toBe(row.orderTotal)

    const bar = mine.rounds[mine.rounds.length - 1]
    expect(bar, 'the newest closed order is the last bar').toEqual({
      cycle_id: cycle.id, name: `E2E Moja ${uniq}`, date: mine.since, ordered: true, grams: 5250, total: row.orderTotal,
    })
    expect(mine.biggest).toEqual({ cycle_id: cycle.id, name: bar.name, date: bar.date, total: row.orderTotal, grams: 5250 })

    expect(mine.coffees).toEqual({
      distinct: 1,
      items: [{ name: `E2E Štatistika ${uniq}`, note: null, type_key: 'espresso', type_label: 'Espresso', grams: 5250, orders_count: 1 }],
    })
    expect(mine.types).toEqual([{ key: 'espresso', label: 'Espresso', grams: 5250, share: 100 }])
    expect(mine.roasteries).toHaveLength(1)
    expect(mine.roasteries[0].grams).toBe(5250)

    // Per-FRIEND: the other friend got a new (missing) bar and not one gram.
    const theirs = await stats(other)
    expect(theirs.orders_count).toBe(0)
    expect(theirs.grams).toBe(0)
    expect(theirs.total).toBe(0)
    expect(theirs.rounds[theirs.rounds.length - 1]).toEqual({
      cycle_id: cycle.id, name: bar.name, date: bar.date, ordered: false, grams: 0, total: 0,
    })
    expect(theirs.coffees.items).toEqual([])
  })
})

// ══════════════════════════════════════════════════════════════════════════════
// §3 — the view
// ══════════════════════════════════════════════════════════════════════════════
const UI = {
  uniq: `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`,
  ctx: null,
  adminToken: '',
  friend: null,
  seq: 0,
}
const uiAdmin = makeAdmin({ ctx: () => UI.ctx, token: () => UI.adminToken, adopt: (t) => { UI.adminToken = t }, timeout: TIMEOUT })

const VIEW = 'portal-my-stats'
const DESKTOP = { width: 1280, height: 900 }
const PHONE = { width: 390, height: 844 }
const EMPTY_TEXT = 'Štatistiky sa zobrazia po prvej uzavretej objednávke kávy.'
const DRAWER_SUB = 'História, moje kávy, káva v čase'

async function ensureUiFriend() {
  if (UI.friend) return UI.friend
  UI.ctx = await playwrightRequest.newContext({ baseURL: BASE_URL, timeout: TIMEOUT })
  const login = await UI.ctx.post('/api/admin/login', { data: { password: ADMIN_PASSWORD } })
  expect(login.status(), 'admin login').toBe(200)
  UI.adminToken = (await login.json()).token
  // A fresh friend per describe (each one's afterAll drops the cached friend), so the
  // username carries a sequence number — a reused one is a 409 on `admin-username`.
  UI.seq += 1
  const username = `msui${UI.seq}_${UI.uniq}`.slice(0, 30)
  const name = `Štatistik UI ${UI.seq} ${UI.uniq}`
  const created = await uiAdmin('/api/friends', { method: 'post', data: { name, phone: '0900 000 232' } })
  expect(created.status(), 'friend create').toBe(201)
  const f = await created.json()
  expect((await uiAdmin(`/api/friends/${f.id}/admin-username`, { method: 'put', data: { username } })).status()).toBe(200)
  expect((await uiAdmin(`/api/friends/${f.id}/reset-password`, { method: 'put', data: { password: 'initPass1' } })).status()).toBe(200)
  const auth = await UI.ctx.post('/api/friends/auth', { data: { username, password: 'initPass1' } })
  expect(auth.status(), 'friend login').toBe(200)
  const body = await auth.json()
  const chg = await UI.ctx.put(`/api/friends/${f.id}/change-password`, {
    headers: { Authorization: `Bearer ${body.token}` },
    data: { currentPassword: 'initPass1', newPassword: 'ownPass1' },
  })
  expect(chg.status(), 'forced change').toBe(200)
  const token = (await chg.json()).token || body.token
  // A restore never opens the first-login gate, but a stray UI login would — stamp it.
  await ackExplainer(UI.ctx, { id: f.id, token })
  UI.friend = { id: f.id, name, token }
  return UI.friend
}

/** Restore a REAL session from storage (no card login, no gate), on a known OPEN landing. */
async function signInStats(page) {
  const friend = await ensureUiFriend()
  await page.addInitScript((value) => {
    localStorage.clear()
    localStorage.setItem('gorifi_friend_auth', value)
  }, JSON.stringify({
    friendId: friend.id, friendName: friend.name, token: friend.token,
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  }))
  // A known OPEN order keeps the closed/uzavreté state modal (which covers the hamburger)
  // from opening by itself; `hasOrder: false` ⇒ the history under the first tab is empty.
  await page.route('**/api/friends/cycles*', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify([{
      id: 72_000, name: 'MS Round', status: 'open', created_at: '2026-11-01 10:00:00',
      total_friends: 0, expected_date: null, type: 'coffee', plan_note: null,
      opens_at: null, closes_at: null, stage: null, parcel_enabled: 0, parcel_fee: 0,
      hasOrder: false, orderTotal: 0, orderStatus: null, orderKilos: 0, orderItemCount: 0,
      orderPickupName: null, orderPacketa: false, orderPaid: false, orderHandedOver: false,
    }]),
  }))
  return friend
}

/** Answer `GET /api/my-stats/*` with `body` for the rest of the page's life; returns a hit counter. */
async function mockStats(page, body) {
  const hits = { n: 0 }
  await page.route('**/api/my-stats/*', (route) => {
    hits.n += 1
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  })
  return hits
}

async function openStats(page, query = '') {
  await page.goto(`/moje-objednavky${query}`)
  await expectLanding(page)
  await expect(page.getByTestId(VIEW)).toBeVisible()
}

const tab = (page, key) => page.locator(`#ms-tab-${key}`)
const panel = (page) => page.getByTestId('stats-panel')

async function expectTab(page, key) {
  for (const k of ['orders', 'coffees', 'time']) {
    await expect(tab(page, k)).toHaveAttribute('aria-selected', k === key ? 'true' : 'false')
    await expect(tab(page, k)).toHaveAttribute('tabindex', k === key ? '0' : '-1')
  }
  await expect(panel(page)).toHaveAttribute('data-tab', key)
  await expect(panel(page)).toHaveAttribute('aria-labelledby', `ms-tab-${key}`)
}

const circleItem = (rank, name, share, tasted, tied = false) => ({ rank, tied, name, note: null, share, tasted })

/** A full history: two years, a skipped order, a tie at the edge of the coffee list, two circle types. */
const MOCK = {
  orders_count: 3, rounds_count: 4, since: '2025-11-03', grams: 4150, total: 162.4, goriffee_total: 121.3, avg_total: 54.13, avg_grams: 1383,
  packeta: { count: 2, fee_total: 6.4, fee: 3.2 },
  streak: { current: 2, longest: 2 },
  biggest: { cycle_id: 3, name: 'Goriffee Marec 2026', date: '2026-03-01', total: 80.5, grams: 2000 },
  rounds: [
    { cycle_id: 9, name: 'Goriffee Október 2025', date: '2025-10-01', ordered: false, grams: 0, total: 0 },
    { cycle_id: 1, name: 'Goriffee November 2025', date: '2025-11-01', ordered: true, grams: 1200, total: 41.9 },
    { cycle_id: 2, name: 'Goriffee Február 2026', date: '2026-02-01', ordered: false, grams: 0, total: 0 },
    { cycle_id: 3, name: 'Goriffee Marec 2026', date: '2026-03-01', ordered: true, grams: 2000, total: 80.5 },
    { cycle_id: 4, name: 'Goriffee Apríl 2026', date: '2026-04-01', ordered: true, grams: 950, total: 40 },
  ],
  coffees: {
    distinct: 6,
    items: [
      { name: 'Brazil Caramelo', note: 'Všetky praženia spolu', type_key: 'espresso', type_label: 'Espresso', grams: 1500, orders_count: 3 },
      { name: 'Ethiopia Guji', note: null, type_key: 'filter', type_label: 'Filter', grams: 1000, orders_count: 2 },
      { name: 'Kenya AA', note: null, type_key: 'espresso', type_label: 'Espresso', grams: 750, orders_count: 1 },
      { name: 'Colombia Huila', note: null, type_key: 'espresso', type_label: 'Espresso', grams: 500, orders_count: 1 },
      { name: 'Peru Decaf', note: null, type_key: 'espresso', type_label: 'Espresso', grams: 200, orders_count: 1 },
      { name: 'Rwanda Bourbon', note: null, type_key: 'filter', type_label: 'Filter', grams: 200, orders_count: 1 },
    ],
  },
  types: [
    { key: 'espresso', label: 'Espresso', grams: 2950, share: 71.1 },
    { key: 'filter', label: 'Filter', grams: 1200, share: 28.9 },
  ],
  roasteries: [{ name: 'Goriffee', grams: 3150 }, { name: 'Robo', grams: 1000 }],
  circle: [
    { key: 'espresso', label: 'Espresso', top: 5, tasted_count: 3, items: [
      circleItem(1, 'Brazil Caramelo', 31.2, true), circleItem(2, 'Kenya AA', 14, true),
      circleItem(3, 'Guatemala Antigua', 9.5, false, true), circleItem(3, 'Colombia Huila', 9.5, true, true),
      circleItem(5, 'Honduras Marcala', 6.1, false),
    ] },
    { key: 'filter', label: 'Filter', top: 5, tasted_count: 0, items: [
      circleItem(1, 'Kenya Kiambu', 40.5, false), circleItem(2, 'Burundi Kayanza', 22, false),
    ] },
  ],
}

/** The other branch of every `v-if`: one year, one roastery, one circle type, under five coffees, nothing skipped. */
const MOCK_SIMPLE = {
  orders_count: 2, rounds_count: 2, since: '2026-08-02', grams: 1750, total: 61.08, goriffee_total: 61.08, avg_total: 30.54, avg_grams: 875,
  packeta: { count: 2, fee_total: 6.7, fee: null },
  streak: { current: 0, longest: 2 },
  biggest: { cycle_id: 1, name: 'Goriffee August 2026', date: '2026-08-01', total: 30.54, grams: 1000 },
  rounds: [
    { cycle_id: 1, name: 'Goriffee August 2026', date: '2026-08-01', ordered: true, grams: 1000, total: 30.54 },
    { cycle_id: 2, name: 'Objednávka 77', date: '2026-09-14', ordered: true, grams: 750, total: 30.54 },
    { cycle_id: 3, name: 'Goriffee Október 2026', date: '2026-10-01', ordered: false, grams: 0, total: 0 },
  ],
  coffees: {
    distinct: 1,
    items: [{ name: 'Brazil Caramelo', note: null, type_key: 'espresso', type_label: 'Espresso', grams: 1750, orders_count: 2 }],
  },
  types: [{ key: 'espresso', label: 'Espresso', grams: 1750, share: 100 }],
  roasteries: [{ name: 'Goriffee', grams: 1750 }],
  circle: [{ key: 'espresso', label: 'Espresso', top: 5, tasted_count: 1, items: [circleItem(1, 'Brazil Caramelo', 31.2, true)] }],
}

const EMPTY = {
  orders_count: 0, rounds_count: 0, since: null, grams: 0, total: 0, goriffee_total: 0, avg_total: 0, avg_grams: 0,
  packeta: { count: 0, fee_total: 0, fee: null }, streak: { current: 0, longest: 0 }, biggest: null,
  rounds: [{ cycle_id: 1, name: 'Goriffee August 2026', date: '2026-08-01', ordered: false, grams: 0, total: 0 }],
  coffees: { distinct: 0, items: [] }, types: [], roasteries: [],
  circle: [{ key: 'espresso', label: 'Espresso', top: 5, tasted_count: 0, items: [circleItem(1, 'Brazil Caramelo', 31.2, false)] }],
}

test.describe('§3a the drawer row, the tabs and `?tab=` (UC-MS-001)', () => {
  test.use({ viewport: DESKTOP })
  test.afterAll(async () => { await UI.ctx?.dispose(); UI.ctx = null; UI.friend = null })

  test('NO new menu row: „Moje objednávky" carries the fixed sub and the „Nové" badge, and the landing never reads the figures', async ({ page }) => {
    await signInStats(page)
    const hits = await mockStats(page, MOCK)
    await page.goto('/')
    await expectLanding(page)

    const menu = await openMenu(page)
    const rows = await menu.locator('.p2-mi').evaluateAll((els) => els.map((el) => ({
      key: el.getAttribute('data-menu-item'),
      label: el.querySelector('.lab')?.textContent?.trim() || '',
      sub: el.querySelector('.sub')?.textContent?.trim() || null,
      badge: el.querySelector('.badge')?.textContent?.trim() || null,
      badgeClass: el.querySelector('.badge')?.className || null,
    })))
    const labels = rows.map((r) => r.label)
    expect(labels.filter((l) => l === 'Moje objednávky'), 'exactly one such row').toHaveLength(1)
    // The statistics are tabs of that row's view — none of them is a row (PO 2026-11-14).
    expect(labels.filter((l) => /štatist|moje kávy|v čase|káva v čase/i.test(l))).toEqual([])
    const row = rows[labels.indexOf('Moje objednávky')]
    expect(row.key).toBe('history')
    expect(row.sub).toBe(DRAWER_SUB)
    if (MY_STATS_NEW_BADGE) {
      expect(row.badge).toBe('Nové')
      const tones = row.badgeClass.split(/\s+/)
      expect(tones, 'the accent tone').toContain('acc')
      // On this drawer `danger`/`ok` mean MONEY (the balance row).
      expect(tones).not.toContain('danger')
      expect(tones).not.toContain('ok')
    } else {
      expect(row.badge, 'the flag is off ⇒ no badge').toBeNull()
    }
    expect(hits.n, 'the landing never reads the statistics').toBe(0)

    await page.keyboard.press('Escape')
    await expect(drawer(page)).toHaveCount(0)
    await menuGo(page, 'Moje objednávky')
    await expect(page).toHaveURL(/\/moje-objednavky$/)
    await expect(page.getByTestId(VIEW)).toBeVisible()
    await expectTab(page, 'orders')
    await expect.poll(() => hits.n, 'ONE read for the whole view').toBe(1)
  })

  test('three tabs: a click selects, renames the heading and writes `?tab=`; the first tab has no parameter; one fetch serves all three', async ({ page }) => {
    await signInStats(page)
    const hits = await mockStats(page, MOCK)
    await openStats(page)

    const list = page.getByTestId('stats-tabs')
    await expect(list).toHaveAttribute('role', 'tablist')
    await expect(list.getByRole('tab')).toHaveText(['Objednávky', 'Moje kávy', 'V čase'])
    await expectTab(page, 'orders')
    await expect(page.getByTestId('stats-heading')).toHaveText('Moje objednávky')
    // The order history is the first tab's — and only the first tab's.
    await expect(page.getByTestId('stats-summary')).toBeVisible()
    await expect(page.getByTestId('stats-history-label')).toHaveText('História objednávok')
    await expect(page.getByTestId('history-empty')).toBeVisible()

    await tab(page, 'coffees').click()
    await expect(page).toHaveURL(/\/moje-objednavky\?tab=kavy$/)
    await expectTab(page, 'coffees')
    await expect(page.getByTestId('stats-heading')).toHaveText('Moje kávy')
    await expect(page.getByTestId('stats-coffees')).toBeVisible()
    await expect(page.getByTestId('history-empty')).toHaveCount(0)
    await expect(page.getByTestId('stats-summary')).toHaveCount(0)

    await tab(page, 'time').click()
    await expect(page).toHaveURL(/\/moje-objednavky\?tab=v-case$/)
    await expectTab(page, 'time')
    await expect(page.getByTestId('stats-heading')).toHaveText('Káva v čase')
    await expect(page.getByTestId('stats-chart')).toBeVisible()
    await expect(page.getByTestId('history-empty')).toHaveCount(0)

    await tab(page, 'orders').click()
    await expect(page).toHaveURL(/\/moje-objednavky$/)
    await expectTab(page, 'orders')
    await expect(page.getByTestId('history-empty')).toBeVisible()

    // The appbar and the drawer still say ONE view: the tab is not a place of its own.
    await expect(page.getByTestId('portal-landing')).toHaveAttribute('data-view', 'history')
    expect(hits.n, 'tabs never re-read').toBe(1)
  })

  test('keyboard: Arrow keys wrap, Home/End jump — each MOVES FOCUS and selects (roving tabindex)', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, MOCK)
    await openStats(page)
    await tab(page, 'orders').focus()

    for (const [key, want, url] of [
      ['ArrowRight', 'coffees', /\?tab=kavy$/],
      ['ArrowRight', 'time', /\?tab=v-case$/],
      ['ArrowRight', 'orders', /\/moje-objednavky$/],
      ['ArrowLeft', 'time', /\?tab=v-case$/],
      ['Home', 'orders', /\/moje-objednavky$/],
      ['End', 'time', /\?tab=v-case$/],
      ['ArrowLeft', 'coffees', /\?tab=kavy$/],
    ]) {
      await page.keyboard.press(key)
      await expectTab(page, want)
      await expect(tab(page, want), `${key} → ${want} has the focus`).toBeFocused()
      await expect(page).toHaveURL(url)
    }
  })

  test('a deep link opens its tab; an unknown `?tab=` is the first one; a reload keeps the tab', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, MOCK)
    await openStats(page, '?tab=v-case')
    await expectTab(page, 'time')
    await expect(page.getByTestId('stats-chart')).toBeVisible()

    await page.reload()
    await expectLanding(page)
    await expectTab(page, 'time')

    await openStats(page, '?tab=kavy')
    await expectTab(page, 'coffees')

    await openStats(page, '?tab=nonsense')
    await expectTab(page, 'orders')
    await expect(page.getByTestId('stats-summary')).toBeVisible()
  })
})

test.describe('§3b the three tabs\' figures (UC-MS-002..004)', () => {
  test.use({ viewport: DESKTOP })
  test.afterAll(async () => { await UI.ctx?.dispose(); UI.ctx = null; UI.friend = null })

  test('Objednávky: kilograms, money, „N z M", packs as 250 g equivalents WITH the note, the average, the Packeta line', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, MOCK)
    await openStats(page)

    const card = page.getByTestId('stats-summary')
    await expect(card).toContainText('Moja káva v číslach')
    await expect(page.getByTestId('stats-since')).toHaveText(/^od 3\.\s11\.\s2025$/)
    await expect(page.getByTestId('stats-kg')).toHaveText(/^\s*4\.15\s*kg\s*$/)
    // The money sits in the hero beside the weight (UC-MS-007), one slash between them.
    await expect(page.getByTestId('stats-total')).toHaveText(/^\s*162\.40\s*EUR\s*$/)
    await expect(card.locator('.ms-hero-row')).toHaveText(/^\s*4\.15\s*kg\s*\/\s*162\.40\s*EUR\s*$/)
    await expect(card).toContainText('kávy a suma za ňu spolu v uzavretých objednávkach')
    await expect(card, 'the old money tile is gone').not.toContainText('Spolu za kávu')

    // Top-left tile: the 30 % e-shop discount on the GORIFFEE spend (121.30 × 30 / 70),
    // not on the whole 162.40.
    const tiles = card.locator('.ms-grid > .ms-tile')
    await expect(tiles).toHaveCount(4)
    await expect(tiles.first()).toHaveAttribute('data-testid', 'stats-saving')
    await expect(page.getByTestId('stats-saving')).toContainText('Ušetrené oproti e-shopu')
    await expect(page.getByTestId('stats-saving').locator('.ms-tile-v')).toHaveText('51.99 EUR')
    await expect(page.getByTestId('stats-saving')).toContainText('pri káve Goriffee')
    await expect(page.getByTestId('stats-orders')).toContainText('3 z 4')
    await expect(page.getByTestId('stats-orders')).toContainText('od prvej objednávky')
    // 4150 g / 250 g = 16.6 ⇒ „≈ 17", and the tile says what a pack is.
    await expect(page.getByTestId('stats-packs')).toContainText('Balíčky kávy')
    await expect(page.getByTestId('stats-packs')).toContainText('≈ 17')
    await expect(page.getByTestId('stats-packs')).toContainText('v prepočte na 250 g')
    await expect(page.getByTestId('stats-avg')).toContainText('54.13 EUR')
    await expect(page.getByTestId('stats-avg')).toContainText('1.38 kg na objednávku')

    await expect(page.getByTestId('stats-footnote')).toHaveText(
      'Počítajú sa uzavreté objednávky kávy. Sumy sú za kávu, bez poplatku za Packetu. Úspora je rozdiel oproti cene v e-shope: káva Goriffee je tu o 30 % lacnejšia – káva Robo sa do nej neráta. Balíčky sú kilá prepočítané na štandardné 250 g balenie – káva sa predáva aj po 150 g, 200 g a 1 kg.',
    )
    await expect(page.getByTestId('stats-packeta')).toHaveText('Packeta: 2 × 3.20 EUR = 6.40 EUR navyše, do súm vyššie sa neráta.')
  })

  test('Objednávky, the other branches: nothing skipped ⇒ „ani jedna vynechaná"; differing fees ⇒ the sum only; an exact pack count has no „≈"', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, MOCK_SIMPLE)
    await openStats(page)
    await expect(page.getByTestId('stats-orders')).toContainText('2 z 2')
    await expect(page.getByTestId('stats-orders')).toContainText('ani jedna vynechaná')
    await expect(page.getByTestId('stats-packs').locator('.ms-tile-v')).toHaveText('7')
    // Goriffee only ⇒ the saving is counted from everything paid (61.08 × 30 / 70).
    await expect(page.getByTestId('stats-total')).toHaveText(/^\s*61\.08\s*EUR\s*$/)
    await expect(page.getByTestId('stats-saving').locator('.ms-tile-v')).toHaveText('26.18 EUR')
    await expect(page.getByTestId('stats-packeta')).toHaveText('Packeta: 6.70 EUR navyše (v 2 objednávkach), do súm vyššie sa neráta.')
  })

  test('Objednávky without a Packeta order: no Packeta line at all', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, { ...MOCK, packeta: { count: 0, fee_total: 0, fee: null } })
    await openStats(page)
    await expect(page.getByTestId('stats-footnote')).toBeVisible()
    await expect(page.getByTestId('stats-packeta')).toHaveCount(0)
  })

  test('Moje kávy: the five most ordered by weight (with the tie note), distinct coffees, roasteries, types, and „Ochutnané N z M" per type', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, MOCK)
    await openStats(page, '?tab=kavy')

    const rows = page.getByTestId('stats-coffees').getByTestId('stats-coffee')
    await expect(rows).toHaveCount(5)
    await expect(rows.nth(0)).toContainText('Brazil Caramelo')
    await expect(rows.nth(0).getByTestId('stats-coffee-kg')).toHaveText('1.5 kg')
    await expect(rows.nth(0)).toContainText('6 × 250 g · v 3 objednávkach')
    await expect(rows.nth(0)).toContainText('Všetky praženia spolu')
    await expect(rows.nth(0)).toContainText('Espresso')
    await expect(rows.nth(1)).toContainText('Ethiopia Guji')
    await expect(rows.nth(1)).toContainText('4 × 250 g · v 2 objednávkach')
    await expect(rows.nth(2)).toContainText('3 × 250 g · v 1 objednávke')
    await expect(rows.nth(4)).toContainText('Peru Decaf')
    await expect(rows.nth(4)).toContainText('≈ 1 × 250 g')
    await expect(page.getByTestId('stats-coffees')).not.toContainText('Rwanda Bourbon')
    // The sixth weighs what the fifth does — the list says so instead of pretending.
    await expect(page.getByTestId('stats-coffee-note')).toHaveText(
      'Mimo zoznamu: ešte 1 káva s rovnakým množstvom (0.2 kg), poradie na konci je preto tesné.',
    )

    await expect(page.getByTestId('stats-distinct')).toContainText('6')
    await expect(page.getByTestId('stats-distinct')).toContainText('rôznych káv')

    const roastery = page.getByTestId('stats-roastery')
    await expect(roastery).toContainText('Pražiareň')
    await expect(roastery).toContainText('Goriffee')
    await expect(roastery).toContainText('3.15 kg')
    await expect(roastery).toContainText('Robo')
    await expect(roastery).toContainText('1 kg')

    const types = page.getByTestId('stats-types').getByTestId('stats-type')
    await expect(types).toHaveCount(2)
    await expect(types.nth(0)).toContainText('Espresso')
    await expect(types.nth(0)).toContainText('71,1 %')
    await expect(types.nth(0)).toContainText('2.95 kg')
    await expect(types.nth(1)).toContainText('28,9 %')

    // The circle's favourites: one type at a time.
    const circle = page.getByTestId('stats-circle')
    await expect(circle).toContainText('Z obľúbených káv ostatných')
    await expect(page.getByTestId('stats-tasted')).toHaveText('Ochutnané 3 z 5')
    const pick = circle.getByTestId('stats-circle-type')
    await expect(pick).toHaveText(['Espresso', 'Filter'])
    await expect(pick.nth(0)).toHaveAttribute('aria-pressed', 'true')
    await expect(pick.nth(1)).toHaveAttribute('aria-pressed', 'false')
    const items = page.getByTestId('stats-circle-list').getByTestId('stats-circle-item')
    await expect(items).toHaveCount(5)
    await expect(items.getByTestId('stats-circle-mark')).toHaveText(['ochutnané', 'ochutnané', 'ešte nie', 'ochutnané', 'ešte nie'])
    await expect(items.nth(0)).toContainText('Brazil Caramelo')
    await expect(items.nth(0)).toContainText('podiel 31,2 %')
    // D11: a share and a rank about the circle — no weight, packs or money.
    const circleText = (await page.getByTestId('stats-circle-list').textContent()) || ''
    expect(circleText).not.toMatch(/\bkg\b|EUR|€|250 g/)

    await pick.nth(1).click()
    await expect(pick.nth(1)).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByTestId('stats-tasted')).toHaveText('Ochutnané 0 z 2')
    await expect(items).toHaveCount(2)
    await expect(items.getByTestId('stats-circle-mark')).toHaveText(['ešte nie', 'ešte nie'])

    const link = page.getByTestId('stats-top-link')
    await expect(link).toHaveText('Celý rebríček Top 5 káv')
    await expect(link).toHaveAttribute('href', '/top-kav')
  })

  test('Moje kávy, the other branches: a short list says it is the whole list; one roastery is one line; one circle type has no switch', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, MOCK_SIMPLE)
    await openStats(page, '?tab=kavy')
    await expect(page.getByTestId('stats-coffee')).toHaveCount(1)
    await expect(page.getByTestId('stats-coffee-note')).toHaveText('Zatiaľ je to celý zoznam – rebríček sa naplní časom.')
    await expect(page.getByTestId('stats-distinct')).toContainText('rôzna káva')
    await expect(page.getByTestId('stats-roastery')).toContainText('Goriffee')
    await expect(page.getByTestId('stats-roastery')).toContainText('všetkých 1.75 kg')
    await expect(page.getByTestId('stats-types').getByTestId('stats-type')).toContainText(['100,0 %'])
    await expect(page.getByTestId('stats-tasted')).toHaveText('Ochutnané 1 z 1')
    await expect(page.getByTestId('stats-circle-type')).toHaveCount(0)
  })

  test('Moje kávy with exactly five coffees and no tie beyond them: no note under the list', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, { ...MOCK, coffees: { distinct: 5, items: MOCK.coffees.items.slice(0, 5) } })
    await openStats(page, '?tab=kavy')
    await expect(page.getByTestId('stats-coffee')).toHaveCount(5)
    await expect(page.getByTestId('stats-coffee-note')).toHaveCount(0)
  })

  test('V čase: one bar per closed order of the year, the newest ORDERED one selected; a bar and a year can be picked; streak, biggest, cups', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, MOCK)
    await openStats(page, '?tab=v-case')

    const chart = page.getByTestId('stats-chart')
    await expect(chart).toContainText('Káva v každej objednávke')
    await expect(chart).toContainText('v kg, rok 2026')
    const years = chart.getByTestId('stats-year')
    await expect(years).toHaveText(['2025', '2026'])
    await expect(years.nth(1), 'the latest year opens').toHaveAttribute('aria-pressed', 'true')

    const bars = chart.getByTestId('stats-bar')
    await expect(bars).toHaveCount(3)
    expect(await bars.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))).toEqual([
      'Feb 2026: bez objednávky', 'Mar 2026: 2 kg', 'Apr 2026: 0.95 kg',
    ])
    expect(await bars.evaluateAll((els) => els.map((el) => el.getAttribute('aria-pressed')))).toEqual(['false', 'false', 'true'])
    expect(await bars.evaluateAll((els) => els.map((el) => el.classList.contains('missing')))).toEqual([true, false, false])

    const detail = page.getByTestId('stats-bar-detail')
    await expect(detail).toHaveAttribute('aria-live', 'polite')
    await expect(detail).toContainText('Goriffee Apríl 2026')
    // 950 g is 3.8 standard packs ⇒ „≈ 4".
    await expect(detail).toContainText('0.95 kg · ≈ 4 × 250 g · 40.00 EUR')

    await bars.nth(1).click()
    await expect(bars.nth(1)).toHaveAttribute('aria-pressed', 'true')
    await expect(bars.nth(2)).toHaveAttribute('aria-pressed', 'false')
    await expect(detail).toContainText('Goriffee Marec 2026')
    await expect(detail).toContainText('2 kg · 8 × 250 g · 80.50 EUR')

    // A skipped order AFTER the first one: just „Bez objednávky."
    await bars.nth(0).click()
    await expect(detail).toContainText('Goriffee Február 2026')
    await expect(detail).toContainText('Bez objednávky.')
    await expect(detail).not.toContainText('prvá objednávka')
    await expect(detail).not.toContainText('EUR')

    // The other year; the pick does not follow it — its newest ordered bar is selected.
    await years.nth(0).click()
    await expect(years.nth(0)).toHaveAttribute('aria-pressed', 'true')
    await expect(chart).toContainText('v kg, rok 2025')
    await expect(bars).toHaveCount(2)
    expect(await bars.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))).toEqual([
      'Okt 2025: bez objednávky', 'Nov 2025: 1.2 kg',
    ])
    await expect(bars.nth(1)).toHaveAttribute('aria-pressed', 'true')
    await expect(detail).toContainText('1.2 kg · ≈ 5 × 250 g · 41.90 EUR')
    // An order from BEFORE the friend's first one says when that was.
    await bars.nth(0).click()
    await expect(detail).toHaveText(/Bez objednávky – prvá objednávka je až z 3\.\s11\.\s2025\./)

    const streak = page.getByTestId('stats-streak')
    await expect(streak).toContainText('Séria bez prestávky')
    await expect(streak.locator('.ms-big')).toHaveText('2')
    await expect(streak).toContainText('objednávky za sebou, stále trvá')

    const biggest = page.getByTestId('stats-biggest')
    await expect(biggest).toContainText('Najväčšia objednávka')
    await expect(biggest).toContainText('80.50 EUR')
    await expect(biggest).toContainText('Goriffee Marec 2026')
    await expect(biggest).toContainText('2 kg')

    // 4150 g / 18 g = 230.6 ⇒ an estimate, rounded to tens.
    const cups = page.getByTestId('stats-cups')
    await expect(cups).toContainText('Odhad šálok')
    await expect(cups).toContainText('≈ 230')
    await expect(cups).toContainText('šálok z 4.15 kg, pri 18 g kávy na šálku')
  })

  test('V čase, the other branches: one year has no switch; a name without a month is labelled by its date; an ended streak does not say „stále trvá"', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, MOCK_SIMPLE)
    await openStats(page, '?tab=v-case')
    await expect(page.getByTestId('stats-year')).toHaveCount(0)
    const bars = page.getByTestId('stats-bar')
    expect(await bars.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')))).toEqual([
      'Aug 2026: 1 kg', '14. 9. 2026: 0.75 kg', 'Okt 2026: bez objednávky',
    ])
    // The newest bar is a skipped one — the selection is the newest ORDERED bar.
    expect(await bars.evaluateAll((els) => els.map((el) => el.getAttribute('aria-pressed')))).toEqual(['false', 'true', 'false'])
    await expect(page.getByTestId('stats-bar-detail')).toContainText('0.75 kg · 3 × 250 g · 30.54 EUR')
    const streak = page.getByTestId('stats-streak')
    await expect(streak.locator('.ms-big')).toHaveText('2')
    await expect(streak).toContainText('objednávky za sebou')
    await expect(streak).not.toContainText('stále trvá')
  })
})

test.describe('§3c states: loading, error + retry, empty (UC-MS-005)', () => {
  test.use({ viewport: DESKTOP })
  test.afterAll(async () => { await UI.ctx?.dispose(); UI.ctx = null; UI.friend = null })

  test('loading: while the answer is HELD a statistics tab says so, and the first tab shows the history with no card', async ({ page }) => {
    await signInStats(page)
    // ⚠ The hold is a GATE the test opens, not a timer — it outlasts `expect.timeout`
    // by construction, so no assertion below can watch the answer land and pass late.
    let release
    const gate = new Promise((r) => { release = r })
    let held = 0
    await page.route('**/api/my-stats/*', async (route) => {
      held += 1
      await gate
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK) })
    })
    await page.goto('/moje-objednavky?tab=kavy')
    await expect(page.getByTestId('stats-loading')).toHaveText('Načítavam štatistiky…')
    await expect.poll(() => held).toBe(1)
    await expect(page.getByTestId('stats-coffees')).toHaveCount(0)
    await expect(page.getByTestId('stats-empty'), 'not „no orders" while it is not known').toHaveCount(0)
    await expect(page.getByTestId('stats-error')).toHaveCount(0)

    await tab(page, 'orders').click()
    await expect(page.getByTestId('history-empty')).toBeVisible()
    await expect(page.getByTestId('stats-summary')).toHaveCount(0)
    await expect(page.getByTestId('stats-loading')).toHaveCount(0)

    release()
    await expect(page.getByTestId('stats-summary')).toBeVisible()
    await tab(page, 'coffees').click()
    await expect(page.getByTestId('stats-coffees')).toBeVisible()
    await expect(page.getByTestId('stats-loading')).toHaveCount(0)
    expect(held, 'one read').toBe(1)
  })

  test('error: a failed read never hides the history; „Skúsiť znova" on either kind of tab reads again and renders the figures', async ({ page }) => {
    await signInStats(page)
    let calls = 0
    await page.route('**/api/my-stats/*', (route) => {
      calls += 1
      if (calls <= 2) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) })
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK) })
    })
    await openStats(page)
    const alert = page.getByTestId('stats-error')
    await expect(alert).toBeVisible()
    await expect(alert).toHaveAttribute('role', 'alert')
    await expect(alert).toContainText('Štatistiky sa nepodarilo načítať.')
    await expect(alert, 'the server\'s message is never echoed').not.toContainText('boom')
    await expect(page.getByTestId('stats-summary')).toHaveCount(0)
    await expect(page.getByTestId('history-empty'), 'the history still works').toBeVisible()

    // The retry fails once more (call 2) and the banner stays…
    await page.getByTestId('stats-retry').click()
    await expect.poll(() => calls).toBe(2)
    await expect(alert).toBeVisible()

    // …on a statistics tab too, where the third read succeeds.
    await tab(page, 'time').click()
    await expect(alert).toBeVisible()
    await expect(page.getByTestId('stats-chart')).toHaveCount(0)
    await expect(page.getByTestId('stats-empty')).toHaveCount(0)
    await alert.getByRole('button', { name: 'Skúsiť znova', exact: true }).click()
    await expect(page.getByTestId('stats-chart')).toBeVisible()
    await expect(alert).toHaveCount(0)
    expect(calls, 'two retries, two requests').toBe(3)
  })

  test('empty: no closed order ⇒ NO card of zeros on the first tab, and both statistics tabs say when figures appear', async ({ page }) => {
    await signInStats(page)
    await mockStats(page, EMPTY)
    await openStats(page)
    await expect(page.getByTestId('history-empty')).toBeVisible()
    await expect(page.getByTestId('stats-summary')).toHaveCount(0)
    await expect(page.getByTestId('stats-history-label')).toHaveCount(0)
    await expect(page.getByTestId('stats-error')).toHaveCount(0)
    await expect(page.getByTestId('stats-empty'), 'the history\'s own empty line is enough here').toHaveCount(0)

    for (const key of ['coffees', 'time']) {
      await tab(page, key).click()
      await expectTab(page, key)
      await expect(page.getByTestId('stats-empty')).toHaveText(EMPTY_TEXT)
      await expect(page.getByTestId('stats-coffees')).toHaveCount(0)
      await expect(page.getByTestId('stats-circle'), 'no „0 z 5" for a friend with no order').toHaveCount(0)
      await expect(page.getByTestId('stats-chart')).toHaveCount(0)
      await expect(page.getByTestId('stats-cups')).toHaveCount(0)
    }
  })

  test('the REAL route on the REAL page: a friend with no order gets the empty state from the live answer', async ({ page }) => {
    const friend = await signInStats(page)
    const served = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/my-stats/${friend.id}`, { timeout: TIMEOUT })
    await page.goto('/moje-objednavky?tab=kavy')
    const res = await served
    expect(res.status()).toBe(200)
    expect(res.request().headers().authorization, 'the friend\'s own session').toBe(`Bearer ${friend.token}`)
    expect((await res.json()).orders_count).toBe(0)
    await expect(page.getByTestId('stats-empty')).toHaveText(EMPTY_TEXT)
  })
})

test.describe('§3d guards: 320 px, a phone, the vocabulary', () => {
  test.afterAll(async () => { await UI.ctx?.dispose(); UI.ctx = null; UI.friend = null })

  /** The document, every ancestor of the view and every element in it: nothing wider than the screen. */
  async function expectNoOverflow(page, where, width) {
    const m = await page.evaluate(() => {
      const client = document.documentElement.clientWidth
      const view = document.querySelector('[data-testid="portal-my-stats"]')
      const chain = []
      for (let el = view; el; el = el.parentElement) {
        if (el.scrollWidth > el.clientWidth + 1) chain.push(`${el.tagName.toLowerCase()}.${el.className} ${el.scrollWidth} > ${el.clientWidth}`)
      }
      const spill = []
      for (const el of view.querySelectorAll('*')) {
        const r = el.getBoundingClientRect()
        if (r.width && (r.right > client + 0.5 || r.left < -0.5)) spill.push(`${el.tagName.toLowerCase()}.${el.className} ${Math.round(r.left)}–${Math.round(r.right)}`)
        if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible') {
          spill.push(`${el.tagName.toLowerCase()}.${el.className} scrolls ${el.scrollWidth} > ${el.clientWidth}`)
        }
      }
      return {
        client, doc: document.documentElement.scrollWidth, body: document.body.scrollWidth, chain, spill,
        elements: view.querySelectorAll('*').length,
      }
    })
    expect(m.client, `${where}: really ${width} px`).toBe(width)
    expect(m.elements, `${where}: a rendered view`).toBeGreaterThan(20)
    // ONE assertion, so a red run names the element and not only „the document is wide".
    const fits = (n) => (n <= m.client ? 'fits' : `${n} > ${m.client}`)
    expect(
      { document: fits(m.doc), body: fits(m.body), ancestors: m.chain, elements: m.spill },
      `${where}: the document, the view's ancestors and the view's own elements`
    ).toEqual({ document: 'fits', body: 'fits', ancestors: [], elements: [] })
  }

  /** Every label a browser can break nowhere, at its longest. */
  const HOSTILE = {
    ...MOCK,
    grams: 123_450, total: 12_345.67, goriffee_total: 12_345.67, avg_total: 4115.22, avg_grams: 41_150,
    orders_count: 28, rounds_count: 30,
    biggest: { cycle_id: 3, name: `Objednavka-${'X'.repeat(70)}`, date: '2026-03-01', total: 12_345.67, grams: 99_950 },
    rounds: Array.from({ length: 12 }, (_, i) => ({
      cycle_id: 100 + i, name: i === 11 ? `Objednavka-${'X'.repeat(70)}` : `Goriffee ${i + 1}`,
      date: `2026-${String(i + 1).padStart(2, '0')}-28`, ordered: i % 5 !== 3, grams: i % 5 !== 3 ? 12_950 + i * 1000 : 0, total: i % 5 !== 3 ? 1234.56 : 0,
    })),
    coffees: {
      distinct: 123,
      items: MOCK.coffees.items.map((c, i) => (i === 0
        ? { ...c, name: `Colombia-La-Moneda-Geisha-${'X'.repeat(54)}`, type_label: `Typ-${'Y'.repeat(40)}`, grams: 99_950, orders_count: 28 }
        : c)),
    },
    types: [
      { key: 'espresso', label: `Typ-${'Y'.repeat(40)}`, grams: 99_950, share: 100 },
      { key: 'filter', label: 'Filter', grams: 0, share: 0 },
    ],
    roasteries: [{ name: `Prazaren-${'Z'.repeat(60)}`, grams: 99_950 }, { name: 'Robo', grams: 1000 }],
    circle: [
      { ...MOCK.circle[0], label: 'Filter Special', items: MOCK.circle[0].items.map((it, i) => (i === 0 ? { ...it, name: `Ethiopia-${'W'.repeat(70)}`, share: 100 } : it)) },
      { ...MOCK.circle[1], label: 'Kapsule' },
    ],
  }

  test.describe('320 px', () => {
    test.use({ viewport: { width: 320, height: 800 } })

    for (const [label, body] of [['ordinary figures', MOCK], ['hostile names and five-digit figures', HOSTILE]]) {
      test(`320 px, ${label}: no horizontal overflow on any of the three tabs`, async ({ page }) => {
        await signInStats(page)
        await mockStats(page, body)
        await openStats(page)
        await expect(page.getByTestId('stats-summary')).toBeVisible()
        await expectNoOverflow(page, 'Objednávky', 320)
        // UC-MS-007: weight and money are ONE line („4.15 kg / 162.40 EUR") for ordinary
        // figures even here; five-digit ones may wrap after the slash (no overflow, above).
        if (body === MOCK) {
          const hero = await page.evaluate(() => {
            const rect = (id) => document.querySelector(`[data-testid="${id}"]`).getBoundingClientRect()
            const kg = rect('stats-kg')
            const money = rect('stats-total')
            return { kgRight: kg.right, kgBottom: kg.bottom, moneyLeft: money.left, moneyTop: money.top }
          })
          expect(hero.moneyLeft, 'the money sits to the RIGHT of the weight').toBeGreaterThan(hero.kgRight)
          expect(hero.moneyTop, 'and on the same line, not under it').toBeLessThan(hero.kgBottom)
        }
        // The three tab labels each stay on ONE line at the narrowest screen.
        const heights = await page.getByTestId('stats-tabs').getByRole('tab').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)))
        expect(new Set(heights).size, `one row of equal tabs: ${heights}`).toBe(1)
        const tops = await page.getByTestId('stats-tabs').getByRole('tab').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)))
        expect(new Set(tops).size, 'the tabs sit side by side').toBe(1)

        await tab(page, 'coffees').click()
        await expect(page.getByTestId('stats-coffees')).toBeVisible()
        await expectNoOverflow(page, 'Moje kávy', 320)
        await page.getByTestId('stats-circle-type').nth(1).click()
        await expectNoOverflow(page, 'Moje kávy, the second circle type', 320)

        await tab(page, 'time').click()
        await expect(page.getByTestId('stats-chart')).toBeVisible()
        await expectNoOverflow(page, 'V čase', 320)
        await page.getByTestId('stats-bar').first().click()
        await expectNoOverflow(page, 'V čase, the first bar picked', 320)
      })
    }
  })

  test.describe('a phone (390 px)', () => {
    test.use({ viewport: PHONE })

    test('390 px: all three tabs fit, and every bar of a twelve-order year is a tappable target', async ({ page }) => {
      await signInStats(page)
      await mockStats(page, HOSTILE)
      await openStats(page)
      await expectNoOverflow(page, 'Objednávky', 390)
      await tab(page, 'coffees').click()
      await expect(page.getByTestId('stats-coffees')).toBeVisible()
      await expectNoOverflow(page, 'Moje kávy', 390)
      await tab(page, 'time').click()
      const bars = page.getByTestId('stats-bar')
      await expect(bars).toHaveCount(12)
      await expectNoOverflow(page, 'V čase', 390)
      // Each bar can actually be picked — none is covered by its neighbour.
      for (const i of [0, 3, 11]) {
        await bars.nth(i).click()
        await expect(bars.nth(i)).toHaveAttribute('aria-pressed', 'true')
      }
      await expect(page.getByTestId('stats-bar-detail')).toContainText('Objednavka-')
    })
  })

  test.describe('vocabulary', () => {
    test.use({ viewport: DESKTOP })

    test('the app\'s own copy on all three tabs never says the banned words or „uzamk…" — and a name that does is DATA, marked and excluded', async ({ page }) => {
      // Catalogue / admin text that would trip the sweep if it were read as app copy.
      const poison = { round: 'Jesenné kolo 2026', coffee: 'Cyklus Blend', roastery: 'Pražiareň Kolo', type: 'Kolá špeciál', circle: 'Cyklus Reserve' }
      for (const [k, v] of Object.entries(poison)) expect(BANNED.test(v), `non-vacuity: „${v}" (${k}) is a banned spelling`).toBe(true)
      const body = {
        ...MOCK,
        biggest: { ...MOCK.biggest, name: poison.round },
        rounds: MOCK.rounds.map((r) => (r.cycle_id === 3 || r.cycle_id === 4 ? { ...r, name: poison.round } : r)),
        coffees: { ...MOCK.coffees, items: MOCK.coffees.items.map((c, i) => (i === 0 ? { ...c, name: poison.coffee, type_label: poison.type } : c)) },
        types: MOCK.types.map((t, i) => (i === 0 ? { ...t, label: poison.type } : t)),
        roasteries: [{ name: poison.roastery, grams: 3150 }, { name: 'Robo', grams: 1000 }],
        circle: [{ ...MOCK.circle[0], items: MOCK.circle[0].items.map((it, i) => (i === 0 ? { ...it, name: poison.circle } : it)) }, MOCK.circle[1]],
      }
      await signInStats(page)
      await mockStats(page, body)

      async function sweep(where, mustSay, data) {
        let copy = ''
        await expect.poll(async () => {
          copy = await page.evaluate(collectAppCopy())
          const hay = copy.toLowerCase()
          return mustSay.filter((p) => !hay.includes(p.toLowerCase()))
        }, `${where}: the screen is rendered`).toEqual([])
        const lines = copy.split('\n').map((l) => l.trim()).filter(Boolean)
        expect(lines.filter((l) => BANNED.test(l)), `${where}: banned vocabulary in app copy`).toEqual([])
        expect(lines.filter((l) => /uzamk/i.test(l)), `${where}: „uzavreté", never „uzamknuté"`).toEqual([])
        const all = (await page.evaluate(collectAllCopy())).toLowerCase()
        const marked = (await page.evaluate(collectMarkedData())).map((s) => s.toLowerCase())
        for (const value of data) {
          const needle = value.toLowerCase()
          expect(all, `${where}: „${value}" is on the screen`).toContain(needle)
          expect(marked.some((m) => m.includes(needle)), `${where}: „${value}" is marked data-user-copy`).toBe(true)
          expect(copy.toLowerCase(), `${where}: „${value}" is not read as app copy`).not.toContain(needle)
        }
      }

      await openStats(page)
      await sweep('Objednávky', ['Moja káva v číslach', 'v prepočte na 250 g', 'História objednávok'], [])

      await tab(page, 'coffees').click()
      await sweep('Moje kávy', ['Najčastejšie objednávané', 'Čo pijem', 'Z obľúbených káv ostatných', 'Ochutnané 3 z 5'],
        [poison.coffee, poison.type, poison.roastery, poison.circle])

      await tab(page, 'time').click()
      await sweep('V čase', ['Káva v každej objednávke', 'Séria bez prestávky', 'Najväčšia objednávka', 'Odhad šálok'], [poison.round])
    })
  })
})

test.describe('§3e the friend\'s own dose per cup (UC-MS-006)', () => {
  test.use({ viewport: DESKTOP })
  test.afterAll(async () => { await UI.ctx?.dispose(); UI.ctx = null; UI.friend = null })

  const cups = (page) => page.getByTestId('stats-cups')
  const profile = (page) => page.getByRole('dialog', { name: 'Upraviť profil' })
  const HELP = 'Podľa tejto gramáže sa počíta odhad šálok v časti „Moje objednávky". Voliteľné.'

  /** Put the REAL friend's dose where a test needs it, and read it back. */
  async function setDose(friend, value) {
    const headers = { Authorization: `Bearer ${friend.token}` }
    const res = await UI.ctx.patch(`/api/friends/${friend.id}/profile`, { headers, data: { cup_grams: value } })
    expect(res.status(), `fixture dose ${value}`).toBe(200)
  }
  async function storedDose(friend) {
    const res = await UI.ctx.get(`/api/friends/${friend.id}/profile`, { headers: { Authorization: `Bearer ${friend.token}` } })
    expect(res.status()).toBe(200)
    return (await res.json()).cup_grams
  }
  /** Every profile PATCH the page sends, with its body. */
  function watchPatches(page) {
    const seen = []
    page.on('request', (req) => {
      if (req.method() === 'PATCH' && /\/api\/friends\/\d+\/profile$/.test(new URL(req.url()).pathname)) seen.push(req.postDataJSON())
    })
    return seen
  }

  test('the card: 18 g until the friend chooses; „Zmeniť gramáž" opens the profile AT the field; saving 15 g recomputes the card at once, with the dose alone on the wire', async ({ page }) => {
    const friend = await signInStats(page)
    await setDose(friend, null)
    const hits = await mockStats(page, MOCK)
    const patches = watchPatches(page)
    await openStats(page, '?tab=v-case')

    // 4150 g: 230.6 cups at 18 g, 276.7 at 15 g.
    await expect(cups(page)).toContainText('≈ 230')
    await expect(cups(page)).toContainText('šálok z 4.15 kg, pri 18 g kávy na šálku')
    const edit = page.getByTestId('stats-cups-edit')
    await expect(edit).toHaveText('Zmeniť gramáž')
    expect(await edit.evaluate((el) => el.tagName), 'a real button').toBe('BUTTON')
    // Non-vacuity for „it opens": nothing is open yet.
    await expect(profile(page)).toHaveCount(0)

    await edit.click()
    const dialog = profile(page)
    await expect(dialog).toBeVisible()
    const row = dialog.getByTestId('profile-cup-row')
    await expect(row.locator('.field-lbl')).toHaveText('Káva na jednu šálku')
    await expect(row.getByTestId('profile-cup-help')).toHaveText(HELP)
    await expect(row.getByRole('group', { name: 'Káva na jednu šálku' })).toContainText('g kávy')
    // The modal is long and the field sits under Packeta: it was brought into view.
    await expect(row.getByTestId('profile-cup-val')).toBeInViewport({ ratio: 1 })
    // A friend who never chose sees the default, not an empty control.
    await expect(row.getByTestId('profile-cup-val')).toHaveText('18')

    for (let i = 0; i < 3; i += 1) await row.getByTestId('profile-cup-dec').click()
    await expect(row.getByTestId('profile-cup-val')).toHaveText('15')
    // Nothing is saved, and the card has not moved, until „Uložiť".
    expect(await storedDose(friend)).toBeNull()
    expect(patches).toEqual([])

    await dialog.getByRole('button', { name: 'Uložiť', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(cups(page)).toContainText('≈ 280')
    await expect(cups(page)).toContainText('šálok z 4.15 kg, pri 15 g kávy na šálku')
    await expect(cups(page)).not.toContainText('18 g')
    expect(await storedDose(friend), 'the row').toBe(15)
    // The delta rule: the name always rides, the dose because it changed — nothing else.
    expect(patches, JSON.stringify(patches)).toEqual([{ name: friend.name, cup_grams: 15 }])
    // The figures were NOT read again: the dose is the friend's, not the payload's.
    expect(hits.n, 'one statistics read for the whole flow').toBe(1)

    // A reload keeps it (the profile read is where it comes from), and the modal re-seeds from it.
    await page.reload()
    await expectLanding(page)
    await expect(cups(page)).toContainText('pri 15 g kávy na šálku')
    await expect(cups(page)).toContainText('≈ 280')
    await page.getByTestId('stats-cups-edit').click()
    await expect(profile(page).getByTestId('profile-cup-val')).toHaveText('15')
  })

  test('the stepper stays inside 5–30 g (a dispatched click included); „Zrušiť" writes nothing; an untouched or returned value is not sent', async ({ page }) => {
    const friend = await signInStats(page)
    await setDose(friend, 6)
    await mockStats(page, MOCK)
    const patches = watchPatches(page)
    await openStats(page, '?tab=v-case')
    // 4150 / 6 = 691.7
    await expect(cups(page)).toContainText('≈ 690')
    await expect(cups(page)).toContainText('pri 6 g kávy na šálku')

    await page.getByTestId('stats-cups-edit').click()
    const dialog = profile(page)
    const val = dialog.getByTestId('profile-cup-val')
    const dec = dialog.getByTestId('profile-cup-dec')
    const inc = dialog.getByTestId('profile-cup-inc')
    await expect(val).toHaveText('6')

    // The floor.
    await dec.click()
    await expect(val).toHaveText('5')
    await dec.click()
    await dec.dispatchEvent('click')
    await expect(val, 'never under the minimum').toHaveText('5')

    // „Zrušiť": the card and the row are what they were.
    await dialog.getByRole('button', { name: 'Zrušiť', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(cups(page)).toContainText('pri 6 g kávy na šálku')
    expect(await storedDose(friend)).toBe(6)
    expect(patches).toEqual([])

    // The ceiling: „+" is disabled at 30, and a dispatched click does not pass it either.
    await setDose(friend, 29)
    await page.reload()
    await expectLanding(page)
    await expect(cups(page)).toContainText('pri 29 g kávy na šálku')
    await page.getByTestId('stats-cups-edit').click()
    await expect(val).toHaveText('29')
    await expect(inc).toBeEnabled()
    await inc.click()
    await expect(val).toHaveText('30')
    await expect(inc).toBeDisabled()
    await inc.dispatchEvent('click')
    await expect(val, 'never over the maximum').toHaveText('30')
    await expect(dec).toBeEnabled()

    // Back to where it started ⇒ not a change ⇒ the dose stays off the wire.
    await dec.click()
    await expect(val).toHaveText('29')
    await dialog.getByRole('button', { name: 'Uložiť', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(patches, JSON.stringify(patches)).toEqual([{ name: friend.name }])
    expect(await storedDose(friend)).toBe(29)
    await expect(cups(page)).toContainText('pri 29 g kávy na šálku')
  })

  test('a friend who never touches the field keeps NULL: saving another field does not write the default into the row', async ({ page }) => {
    const friend = await signInStats(page)
    await setDose(friend, null)
    await mockStats(page, MOCK)
    const patches = watchPatches(page)
    await openStats(page, '?tab=v-case')
    await page.getByTestId('stats-cups-edit').click()
    const dialog = profile(page)
    await expect(dialog.getByTestId('profile-cup-val')).toHaveText('18')
    await dialog.locator('#pp-profile-packeta').fill('Z-BOX Dávková 5, Bratislava')
    await dialog.getByRole('button', { name: 'Uložiť', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    expect(patches, JSON.stringify(patches)).toEqual([{ name: friend.name, packeta_address: 'Z-BOX Dávková 5, Bratislava' }])
    expect(await storedDose(friend), 'still „never chosen"').toBeNull()
    await expect(cups(page)).toContainText('pri 18 g kávy na šálku')
  })

  // ⚠ REGRESSION (PO on staging, 2026-11-14: „ak mením počet gramov, neaktivuje sa mi tlačidlo
  // uložiť"). „Mobil *" is required since PI-T10, so „Uložiť" stayed disabled for a friend with
  // no phone on file — 44 of 87 on production — and the OPTIONAL dose could not be saved at
  // all. Every other test here uses a fixture WITH a phone, which is how it shipped to staging.
  test('⚠ a friend with NO phone on file can save the dose — the dose alone; any other edit asks for the phone again', async ({ page }) => {
    const friend = await signInStats(page)
    await setDose(friend, null)
    const phoneOf = async () => {
      const res = await UI.ctx.get(`/api/friends/${friend.id}/profile`, { headers: { Authorization: `Bearer ${friend.token}` } })
      expect(res.status()).toBe(200)
      return (await res.json()).phone
    }
    const fixturePhone = await phoneOf()
    expect(fixturePhone, 'fixture precondition').toBeTruthy()
    // Only the ADMIN route can clear a phone (the friend's own PATCH 400s a blank one).
    expect((await uiAdmin(`/api/friends/${friend.id}`, { method: 'patch', data: { phone: null } })).status(), 'admin clears the phone').toBe(200)
    try {
      expect(await phoneOf(), 'the friend has no phone on file').toBeFalsy()
      await mockStats(page, MOCK)
      const patches = watchPatches(page)
      await openStats(page, '?tab=v-case')
      await page.getByTestId('stats-cups-edit').click()
      const dialog = profile(page)
      const save = dialog.getByRole('button', { name: 'Uložiť', exact: true })
      const val = dialog.getByTestId('profile-cup-val')
      const packeta = dialog.locator('#pp-profile-packeta')
      const name = dialog.locator('#pp-profile-name')
      await expect(dialog.getByLabel('Mobil *')).toHaveValue('')
      await expect(val).toHaveText('18')
      // PI-T10's rule stands while nothing but the phone is missing…
      await expect(save, 'no phone, nothing changed').toBeDisabled()
      // …and a dispatched click on the disabled button reaches the JS guard, not the wire.
      await save.dispatchEvent('click')

      // The dose changes ⇒ the form can be saved.
      await dialog.getByTestId('profile-cup-dec').click()
      await expect(val).toHaveText('17')
      await expect(save, 'a dose-only change').toBeEnabled()

      // Any OTHER edit beside it is a profile edit again, and the phone is required for it.
      // (The friend is shared: an earlier test may have left a Packeta address on the row, so
      // „back to what it was" is the OPEN-TIME value, never a typed ''.)
      const packetaWas = await packeta.inputValue()
      await packeta.fill(`${packetaWas} x`)
      await expect(save, 'dose + Packeta').toBeDisabled()
      await packeta.fill(packetaWas)
      await expect(save).toBeEnabled()
      await name.fill(`${friend.name} x`)
      await expect(save, 'dose + name').toBeDisabled()
      await save.dispatchEvent('click')
      await name.fill(friend.name)
      await expect(save).toBeEnabled()
      // Back at the open-time dose ⇒ nothing to save without a phone.
      await dialog.getByTestId('profile-cup-inc').click()
      await expect(val).toHaveText('18')
      await expect(save, 'the dose is back where it was').toBeDisabled()
      await dialog.getByTestId('profile-cup-dec').click()
      await expect(val).toHaveText('17')
      expect(patches, 'nothing went out while refused').toEqual([])

      await save.click()
      await expect(dialog).toHaveCount(0)
      // 4150 / 17 = 244.1
      await expect(cups(page)).toContainText('≈ 240')
      await expect(cups(page)).toContainText('pri 17 g kávy na šálku')
      // The PATCH does not mention the phone, so the server's blank-phone 400 never fires.
      expect(patches, JSON.stringify(patches)).toEqual([{ name: friend.name, cup_grams: 17 }])
      expect(await storedDose(friend), 'the row').toBe(17)
      expect(await phoneOf(), 'still no phone — the save invented none').toBeFalsy()
    } finally {
      // The friend is shared by this describe's later tests, which need a saveable form.
      await uiAdmin(`/api/friends/${friend.id}`, { method: 'patch', data: { phone: fixturePhone } })
      await setDose(friend, null)
    }
  })

  test.describe('320 px', () => {
    test.use({ viewport: { width: 320, height: 800 } })

    test('320 px: the card with its button and the profile\'s dose row both fit', async ({ page }) => {
      const friend = await signInStats(page)
      await setDose(friend, 30)
      await mockStats(page, { ...MOCK, grams: 123_450 })
      await openStats(page, '?tab=v-case')
      const card = cups(page)
      await expect(card).toContainText('pri 30 g kávy na šálku')
      const m = await card.evaluate((el) => {
        const client = document.documentElement.clientWidth
        const spill = []
        for (const node of [el, ...el.querySelectorAll('*')]) {
          const r = node.getBoundingClientRect()
          if (r.width && (r.right > client + 0.5 || r.left < -0.5)) spill.push(`${node.tagName}.${node.className} ${Math.round(r.left)}–${Math.round(r.right)}`)
        }
        return { client, doc: document.documentElement.scrollWidth, spill }
      })
      expect(m.client).toBe(320)
      expect({ doc: m.doc <= m.client, spill: m.spill }, JSON.stringify(m)).toEqual({ doc: true, spill: [] })
      // A touch target, not a hairline of text.
      const box = await page.getByTestId('stats-cups-edit').boundingBox()
      expect(box.height, `button height ${box.height}`).toBeGreaterThanOrEqual(32)

      await page.getByTestId('stats-cups-edit').click()
      const dialog = profile(page)
      const row = dialog.getByTestId('profile-cup-row')
      await expect(row.getByTestId('profile-cup-val')).toBeInViewport({ ratio: 1 })
      // The LAYER and every scroller in it (CLAUDE.md: never only the document).
      const layer = await row.evaluate((el) => {
        const client = document.documentElement.clientWidth
        const wide = []
        for (let n = el; n; n = n.parentElement) {
          if (n.scrollWidth > n.clientWidth + 1) wide.push(`${n.tagName}.${n.className} ${n.scrollWidth} > ${n.clientWidth}`)
        }
        const spill = []
        for (const node of [el, ...el.querySelectorAll('*')]) {
          const r = node.getBoundingClientRect()
          if (r.width && (r.right > client + 0.5 || r.left < -0.5)) spill.push(`${node.tagName}.${node.className} ${Math.round(r.left)}–${Math.round(r.right)}`)
        }
        return { wide, spill, nodes: el.querySelectorAll('*').length }
      })
      expect(layer.nodes, 'a rendered row').toBeGreaterThan(5)
      expect({ wide: layer.wide, spill: layer.spill }, JSON.stringify(layer)).toEqual({ wide: [], spill: [] })
    })
  })
})
