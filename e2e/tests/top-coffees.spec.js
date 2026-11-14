// Module 22 — „Top 5 káv" (docs/specification/22-top-coffees.md).
//
// §1 THE METRIC — `backend/src/helpers/top-coffees.js` is PURE (no DB import), so this
//    file imports it with plain node and drives it with SYNTHETIC rows: this repo's unit
//    test substitute (the `cycle-stages.spec.js` pattern). Every decision of TC-T1's list
//    has a test built so that mutating that ONE rule reds it — the numbers are chosen to
//    make the wrong rule give a different answer, never the same one by coincidence.
// §2 THE ROUTE — `GET /api/top-coffees`: friend-authenticated (an admin token alone is not
//    a friend), `no-store`, a CLOSED key set (D11: no kg, no packs, no money, no ids), and
//    D1's status predicate proven both ways on the live server: an OPEN round with sales
//    leaves the answer byte-identical, LOCKING it moves it.
//
// §3 THE VIEW (TC-T4) — `/top-kav` through the real UI: the drawer row, the route, the
//    tabs, the ranking as the API answered it (expected values are read off the response
//    the PAGE received, never typed from the template), ~~phone disclosure vs desktop
//    always-open~~ ~~the compact Top N vs the ONE-button expanded ranking WITH details~~
//    ONE row shape in both states — the ONE button only ADDS rows, the explanation card
//    opens from its own link (TC-T7, PO 2026-11-14) — on both viewports, the loading / error / empty states, „Ako sa to počíta?", the 320 px
//    overflow guard, the rendered-copy vocabulary sweep and the D11 no-amounts pin.
//    (The moved portal pins live in their own files — portal-menu / -shell / -appbar /
//    -landing / -session-boundary / self-hosted-fonts.)
import { test, expect, request as playwrightRequest } from '@playwright/test'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ADMIN_PASSWORD, FRIENDS_PASSWORD } from '../fixtures.js'
import { makeAdmin } from '../helpers/admin.js'
import { ackExplainer, drawer, expectLanding, expectNoLanding, menuGo, openMenu } from '../helpers/portal.js'
import { TOP_COFFEES_NEW_BADGE } from '../helpers/features.js'
import { collectAllCopy, collectAppCopy, collectMarkedData } from '../helpers/copy-sweep.js'
import { BANNED } from '../helpers/vocabulary.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '../..')
const HELPER = resolve(REPO, 'backend/src/helpers/top-coffees.js')
const PLURAL = resolve(REPO, 'frontend/src/lib/plural.js')

const BASE_URL = process.env.BASE_URL || 'http://localhost:3997'
const TIMEOUT = 20_000

// ── synthetic row builders (the helper's input shapes) ──────────────────────────
const cyc = (id, status = 'completed', type = 'coffee') => ({ id, status, type })
const cat = (id, name, purpose = 'Espresso') => ({ id, name, purpose })
// `active: 1` — an offer a friend could order. `offOff` builds the INACTIVE row the admin's
// catalogue untick / product DELETE leaves behind (`products.active = 0`).
const off = (coffee_id, ...cycleIds) => cycleIds.map((cycle_id) => ({ coffee_id, cycle_id, active: 1 }))
const offOff = (coffee_id, ...cycleIds) => cycleIds.map((cycle_id) => ({ coffee_id, cycle_id, active: 0 }))
const sale = (coffee_id, cycle_id, quantity, variant = '1kg', kind = 'friend', status) => ({
  coffee_id, cycle_id, variant, quantity, kind,
  status: status === undefined ? (kind === 'friend' ? 'submitted' : null) : status,
})

let tc = null
let plural = null
const typeOf = (res, key) => res.types.find((t) => t.key === key)
const names = (res, key) => typeOf(res, key).items.map((i) => i.name)
const item = (res, key, name) => typeOf(res, key).items.find((i) => i.name === name)

// ═══════════════════════════════════════════════════════════════════════════════
// §1 THE PURE HELPER
// ═══════════════════════════════════════════════════════════════════════════════
test.describe('§1 helpers/top-coffees.js — the one home of the metric', () => {
  test.beforeAll(async () => {
    tc = await import(pathToFileURL(HELPER).href)
    plural = await import(pathToFileURL(PLURAL).href)
  })

  test('the response shape: four types in the fixed order, the closed key sets (D11), empty input', () => {
    const res = tc.rankTopCoffees({ cycles: [], catalog: [], offered: [], sales: [] })
    expect(Object.keys(res).sort()).toEqual(['orders_count', 'types'])
    expect(res.orders_count).toBe(0)
    expect(res.types.map((t) => t.key)).toEqual(['espresso', 'filter', 'filter_special', 'capsules'])
    expect(res.types.map((t) => t.label)).toEqual(['Espresso', 'Filter', 'Filter Special', 'Kapsule'])
    expect(res.types.map((t) => t.top)).toEqual([5, 5, 5, 3])
    for (const t of res.types) {
      expect(Object.keys(t).sort()).toEqual(['items', 'key', 'label', 'orders_count', 'top'])
      expect(t.orders_count, `${t.key}: never offered ⇒ 0`).toBe(0)
      expect(t.items).toEqual([])
    }

    // A populated answer carries exactly the six item keys — no kg, packs, money or ids.
    const full = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog: [cat(10, 'Alfa')],
      offered: off(10, 1, 2),
      sales: [sale(10, 1, 3), sale(10, 2, 1)],
    })
    const it = typeOf(full, 'espresso').items[0]
    expect(Object.keys(it).sort()).toEqual(['name', 'note', 'offered_count', 'rank', 'share', 'tied'])
    expect(it).toEqual({ rank: 1, tied: false, name: 'Alfa', note: null, share: 100, offered_count: 2 })
  })

  test('D1 — only coffee rounds that are locked or completed count; a NULL type is coffee', () => {
    // Cycles 1–2 count (one with a NULL type). 3 open, 4 planned, 5 a bakery round.
    const cycles = [cyc(1), cyc(2, 'locked', null), cyc(3, 'open'), cyc(4, 'planned'), cyc(5, 'completed', 'bakery')]
    const catalog = [cat(10, 'Alfa'), cat(11, 'Beta')]
    const offered = [...off(10, 1, 2, 3, 4, 5), ...off(11, 1, 2, 3, 4, 5)]
    const sales = [
      sale(10, 1, 1), sale(10, 2, 1), sale(11, 1, 1), sale(11, 2, 1),
      // Beta's huge sales in the three NON-counted rounds must change nothing.
      sale(11, 3, 50), sale(11, 4, 50), sale(11, 5, 50),
    ]
    const res = tc.rankTopCoffees({ cycles, catalog, offered, sales })
    expect(res.orders_count, 'two counted rounds').toBe(2)
    expect(typeOf(res, 'espresso').orders_count).toBe(2)
    expect(item(res, 'espresso', 'Alfa').share).toBe(50)
    expect(item(res, 'espresso', 'Beta').share).toBe(50)
    expect(item(res, 'espresso', 'Alfa').offered_count, 'offers in uncounted rounds are not offers').toBe(2)

    // Offered ONLY in non-counted rounds ⇒ not eligible at all.
    const res2 = tc.rankTopCoffees({ cycles, catalog: [cat(12, 'Gama')], offered: off(12, 3, 4, 5), sales: [sale(12, 3, 9)] })
    expect(typeOf(res2, 'espresso').items).toEqual([])
    expect(typeOf(res2, 'espresso').orders_count).toBe(0)

    expect(tc.isCountedCycle({ type: null, status: 'completed' })).toBe(true)
    expect(tc.isCountedCycle({ type: 'coffee', status: 'open' })).toBe(false)
    expect(tc.isCountedCycle({ type: 'bakery', status: 'locked' })).toBe(false)
  })

  test('D2 — POOLED share (Σ coffee ÷ Σ type over its offered rounds), never an average of per-round shares', () => {
    // Round 1: the type sold 10 kg, Alfa 1 kg (10 %). Round 2: the type sold 1 kg, all Alfa (100 %).
    // Pooled: 2 / 11 = 18.2 %. The average of shares would be 55.0 %.
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog: [cat(10, 'Alfa'), cat(11, 'Beta')],
      offered: [...off(10, 1, 2), ...off(11, 1)],
      sales: [sale(10, 1, 1), sale(11, 1, 9), sale(10, 2, 1)],
    })
    expect(item(res, 'espresso', 'Alfa').share).toBe(18.2)
  })

  test('D2 — the denominator spans only the rounds in which THAT coffee was on offer', () => {
    // Alfa offered in rounds 1–2 only; round 3 sold 100 kg of the type without Alfa.
    // Round 1: Alfa 1 of 2 kg, round 2: Alfa 1 of 2 kg ⇒ 50.0 %. With round 3 in the
    // denominator it would read 2 / 104 = 1.9 %.
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2), cyc(3)],
      catalog: [cat(10, 'Alfa'), cat(11, 'Beta')],
      offered: [...off(10, 1, 2), ...off(11, 1, 2, 3)],
      sales: [sale(10, 1, 1), sale(11, 1, 1), sale(10, 2, 1), sale(11, 2, 1), sale(11, 3, 100)],
    })
    expect(item(res, 'espresso', 'Alfa').share).toBe(50)
    expect(item(res, 'espresso', 'Beta').share, 'Beta: 102 of 104').toBe(98.1)
  })

  test('D3 — kilograms for the bean types (by variant), PACKS for capsules', () => {
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog: [
        cat(10, 'Alfa'), cat(11, 'Beta'),
        cat(20, 'Kapsula X', 'Nespresso'), cat(21, 'Kapsula Y', 'Kapsule'),
      ],
      offered: [...off(10, 1, 2), ...off(11, 1, 2), ...off(20, 1, 2), ...off(21, 1, 2)],
      sales: [
        // Alfa 4 × 250 g = 1 kg, Beta 1 × 1 kg = 1 kg ⇒ 50 / 50 (by packs it would be 80 / 20).
        sale(10, 1, 4, '250g'), sale(11, 1, 1, '1kg'),
        // X 10 packs of 20 × 5 g (1.0 kg), Y 10 packs of 8 × 12 g (0.96 kg) ⇒ 50 / 50 by packs
        // (51.0 / 49.0 by weight). BOTH capsule spellings are ONE bucket.
        sale(20, 2, 10, '20pc5g'), sale(21, 2, 10, '8pc12g'),
      ],
    })
    expect(item(res, 'espresso', 'Alfa').share).toBe(50)
    expect(item(res, 'espresso', 'Beta').share).toBe(50)
    expect(item(res, 'capsules', 'Kapsula X').share).toBe(50)
    expect(item(res, 'capsules', 'Kapsula Y').share).toBe(50)
    expect(typeOf(res, 'capsules').orders_count).toBe(2)
    expect(tc.saleAmount('capsules', '20pc5g', 3)).toBe(3)
    expect(tc.saleAmount('espresso', '500g', 3)).toBe(1.5)
  })

  test('an unknown variant weighs 0 — dropped from the coffee AND the type total, never guessed', () => {
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog: [cat(10, 'Alfa'), cat(11, 'Beta')],
      offered: [...off(10, 1, 2), ...off(11, 1, 2)],
      sales: [
        sale(10, 1, 1), sale(11, 1, 1),
        // Junk that must weigh nothing — incl. Object.prototype keys (own-property safety).
        sale(11, 2, 50, 'unit'), sale(11, 2, 50, 'xyz'), sale(11, 2, 50, 'constructor'),
        sale(11, 2, 50, '__proto__'), sale(11, 2, 50, null),
      ],
    })
    expect(item(res, 'espresso', 'Alfa').share).toBe(50)
    expect(item(res, 'espresso', 'Beta').share).toBe(50)
    for (const v of ['unit', 'xyz', 'constructor', 'toString', '__proto__', null, undefined, 5]) {
      expect(tc.saleAmount('espresso', v, 4), String(v)).toBe(0)
    }
    for (const q of [-1, NaN, Infinity, '2', null]) {
      expect(tc.saleAmount('espresso', '1kg', q), `quantity ${q}`).toBe(0)
    }
  })

  test('sales: submitted friend orders + non-cancelled guest orders only (a cancelled guest, a draft friend count for nothing)', () => {
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog: [cat(10, 'Alfa'), cat(11, 'Beta')],
      offered: [...off(10, 1, 2), ...off(11, 1, 2)],
      sales: [
        sale(10, 1, 1), sale(11, 1, 1, '1kg', 'guest'), // guest with status NULL counts
        sale(11, 2, 1, '1kg', 'guest', 'submitted'), sale(10, 2, 1),
        sale(11, 2, 40, '1kg', 'guest', 'cancelled'), // never counts
        sale(11, 2, 40, '1kg', 'friend', 'draft'), // never counts
        sale(11, 2, 40, '1kg', 'friend', null), // a friend line without `submitted` never counts
      ],
    })
    expect(item(res, 'espresso', 'Alfa').share).toBe(50)
    expect(item(res, 'espresso', 'Beta').share).toBe(50)
    expect(tc.isCountedSale({ kind: 'guest', status: null })).toBe(true)
    expect(tc.isCountedSale({ kind: 'guest', status: 'cancelled' })).toBe(false)
    expect(tc.isCountedSale({ kind: 'friend', status: 'submitted' })).toBe(true)
    expect(tc.isCountedSale({ kind: 'friend', status: 'draft' })).toBe(false)
  })

  test('a NULL source id or an unknown catalogue id is ignored everywhere; an unranked purpose (Brew Bags) is not a type', () => {
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog: [cat(10, 'Alfa'), cat(11, 'Beta'), cat(30, 'Vrecúška', 'Brew Bags')],
      offered: [...off(10, 1, 2), ...off(11, 1, 2), ...off(null, 1, 2), ...off(999, 1, 2), ...off(30, 1, 2)],
      sales: [
        sale(10, 1, 1), sale(11, 1, 1), sale(10, 2, 1), sale(11, 2, 1),
        sale(null, 1, 50), sale(999, 2, 50), sale(30, 1, 50, '8pc12g'),
      ],
    })
    expect(item(res, 'espresso', 'Alfa').share).toBe(50)
    expect(res.types.map((t) => t.key)).toEqual(['espresso', 'filter', 'filter_special', 'capsules'])
    expect(res.types.flatMap((t) => t.items.map((i) => i.name))).not.toContain('Vrecúška')
    expect(tc.typeKeyOfPurpose('Brew Bags')).toBeNull()
    expect(tc.typeKeyOfPurpose('Nespresso')).toBe('capsules')
    expect(tc.typeKeyOfPurpose('Kapsule')).toBe('capsules')
  })

  test('D4 — eligibility needs ≥ 2 counted rounds on offer; one dazzling round is not enough', () => {
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog: [cat(10, 'Alfa'), cat(11, 'Beta'), cat(12, 'Jednorazovka')],
      offered: [...off(10, 1, 2), ...off(11, 1, 2), ...off(12, 2)],
      sales: [sale(10, 1, 1), sale(11, 1, 1), sale(10, 2, 1), sale(11, 2, 1), sale(12, 2, 100)],
    })
    expect(names(res, 'espresso')).toEqual(['Alfa', 'Beta'])
    expect(tc.MIN_OFFERED).toBe(2)
  })

  // ~~exactly N entries~~ — PO 2026-11-14: the helper no longer cuts. `items` is the WHOLE
  // eligible ranking and `top` (5 / 3) is how many the compact SCREEN shows (§3d pins the
  // view's `slice(0, top)`).
  test('D5 — `top` is 5 for the bean types and 3 for capsules; `items` is the WHOLE eligible ranking, never cut', () => {
    const espresso = Array.from({ length: 7 }, (_, i) => cat(10 + i, `Espresso ${i}`))
    const caps = Array.from({ length: 4 }, (_, i) => cat(30 + i, `Kapsula ${i}`, 'Nespresso'))
    const all = [...espresso, ...caps]
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog: all,
      offered: all.flatMap((c) => off(c.id, 1, 2)),
      // Distinct amounts so there are no ties at all: 1, 2, 3 … kg/packs.
      sales: all.flatMap((c, i) => [sale(c.id, 1, i + 1, c.purpose === 'Nespresso' ? '20pc5g' : '1kg')]),
    })
    expect(typeOf(res, 'espresso').top).toBe(5)
    expect(typeOf(res, 'capsules').top).toBe(3)
    expect(tc.TOP_COFFEE_TYPES.map((t) => [t.key, t.top])).toEqual([['espresso', 5], ['filter', 5], ['filter_special', 5], ['capsules', 3]])
    expect(typeOf(res, 'espresso').items).toHaveLength(7)
    expect(typeOf(res, 'capsules').items).toHaveLength(4)
    expect(names(res, 'espresso')).toEqual([
      'Espresso 6', 'Espresso 5', 'Espresso 4', 'Espresso 3', 'Espresso 2', 'Espresso 1', 'Espresso 0',
    ])
    expect(typeOf(res, 'espresso').items.map((i) => i.rank)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(names(res, 'capsules')).toEqual(['Kapsula 3', 'Kapsula 2', 'Kapsula 1', 'Kapsula 0'])
  })

  test('D7 — every Brazil Caramelo roast merges into ONE entry per type (a NAME rule): comma spelling in, capsule and decaf out', () => {
    const catalog = [
      cat(15, 'Brazil, Caramelo - Natural'),
      cat(51, 'Brazil Caramelo - Full-city roast'),
      cat(52, 'BRAZIL  CARAMELO – medium roast'),
      cat(14, 'Brazil Caramelo Decaf Espresso'),
      cat(18, 'Brazil Caramelo - Kávové kapsule', 'Nespresso'),
      cat(19, 'Brazil Caramelo kapsule II', 'Nespresso'),
      cat(60, 'Brazil Caramelo Filter', 'Filter'),
      cat(61, 'Brazil, Caramelo - pour over', 'Filter'),
      cat(70, 'Brazil Carameloso'),
      cat(11, 'Highlander espresso blend'),
    ]
    // Each roast is offered in ONE round only — individually INELIGIBLE (D4); merged, the
    // espresso entry spans three rounds and the filter one two.
    const offered = [
      ...off(15, 1), ...off(51, 2), ...off(52, 3), ...off(14, 1, 2), ...off(18, 1, 2), ...off(19, 2, 3),
      ...off(60, 1), ...off(61, 2), ...off(70, 1, 2), ...off(11, 1, 2, 3),
    ]
    const sales = [
      sale(15, 1, 2), sale(51, 2, 2), sale(52, 3, 2), sale(14, 1, 1), sale(14, 2, 1),
      sale(70, 1, 1), sale(70, 2, 1), sale(11, 1, 1), sale(11, 2, 1), sale(11, 3, 2),
      sale(18, 1, 3, '20pc5g'), sale(18, 2, 1, '20pc5g'), sale(19, 2, 1, '20pc5g'), sale(19, 3, 1, '20pc5g'),
      sale(60, 1, 1), sale(61, 2, 1),
    ]
    const res = tc.rankTopCoffees({ cycles: [cyc(1), cyc(2), cyc(3)], catalog, offered, sales })

    const caramelo = item(res, 'espresso', 'Brazil Caramelo')
    expect(caramelo, 'the merged espresso entry exists').toBeTruthy()
    expect(caramelo.note).toBe('Všetky praženia spolu')
    expect(caramelo.offered_count, 'the union of its roasts’ rounds').toBe(3)
    // Merged: 6 kg of the type's 6 + 2 (decaf) + 2 (Carameloso) + 4 (Highlander) = 14 ⇒ 42.9 %.
    expect(caramelo.share).toBe(42.9)
    expect(names(res, 'espresso').filter((n) => n === 'Brazil Caramelo'), 'ONE espresso entry').toHaveLength(1)
    expect(names(res, 'espresso'), 'decaf stays its own coffee').toContain('Brazil Caramelo Decaf Espresso')
    expect(names(res, 'espresso'), 'a different word is not a roast of it').toContain('Brazil Carameloso')
    expect(item(res, 'espresso', 'Brazil Caramelo Decaf Espresso').note).toBeNull()

    // Capsules never merge, even two of them.
    expect(names(res, 'capsules').sort()).toEqual(['Brazil Caramelo - Kávové kapsule', 'Brazil Caramelo kapsule II'])
    expect(typeOf(res, 'capsules').items.every((i) => i.note === null)).toBe(true)

    // Per TYPE: the two filter roasts are their own merged Filter entry.
    expect(item(res, 'filter', 'Brazil Caramelo')).toMatchObject({ note: 'Všetky praženia spolu', offered_count: 2, share: 100 })

    expect(tc.isCarameloRoast('Brazil, Caramelo - Natural', 'espresso')).toBe(true)
    expect(tc.isCarameloRoast('Brazil Caramelo Decaf Espresso', 'espresso')).toBe(false)
    expect(tc.isCarameloRoast('Brazil Caramelo - Kávové kapsule', 'capsules')).toBe(false)
    expect(tc.isCarameloRoast('Brazil Carameloso', 'espresso')).toBe(false)
    // Decaf is any „decaf…" word or the Slovak „bez kofe…" (review 2026-11-14, spec D7).
    expect(tc.isCarameloRoast('Brazil Caramelo Decaffeinated', 'espresso')).toBe(false)
    expect(tc.isCarameloRoast('Brazil Caramelo bez kofeínu', 'espresso')).toBe(false)
    expect(tc.isCarameloRoast('Brazil Caramelo – BEZ KOFEÍNU', 'filter')).toBe(false)
  })

  test('D7 — the wider decaf words keep their own entry in the ranking, too', () => {
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog: [cat(15, 'Brazil Caramelo Natural'), cat(16, 'Brazil Caramelo Decaffeinated'), cat(17, 'Brazil Caramelo bez kofeínu')],
      offered: [...off(15, 1, 2), ...off(16, 1, 2), ...off(17, 1, 2)],
      sales: [sale(15, 1, 2), sale(16, 1, 1), sale(17, 2, 1)],
    })
    expect(names(res, 'espresso').sort()).toEqual(['Brazil Caramelo', 'Brazil Caramelo Decaffeinated', 'Brazil Caramelo bez kofeínu'].sort())
    expect(item(res, 'espresso', 'Brazil Caramelo').share, 'only the natural roast: 2 of 4 kg').toBe(50)
  })

  test('OFFERED — an INACTIVE unsold row is no offer: no offered_count, no eligibility, no denominator, no type N', () => {
    // Alfa: active in rounds 1–2, an unticked (inactive) leftover in round 3, where the
    // type sold 100 kg without it. Beta: active in round 1, inactive in round 2 — so ONE
    // real offer and NOT eligible. Round 4: the only Filter row is inactive and unsold.
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2), cyc(3), cyc(4)],
      catalog: [cat(10, 'Alfa'), cat(11, 'Beta'), cat(12, 'Gama'), cat(40, 'Filtrovka', 'Filter')],
      offered: [
        ...off(10, 1, 2), ...offOff(10, 3), ...off(11, 1), ...offOff(11, 2), ...off(12, 1, 2, 3),
        ...off(40, 1, 2), ...offOff(40, 4),
      ],
      sales: [
        sale(10, 1, 1), sale(12, 1, 1), sale(10, 2, 1), sale(12, 2, 1), sale(12, 3, 100),
        sale(11, 1, 5), sale(40, 1, 1), sale(40, 2, 1),
      ],
    })
    // Alfa: 2 of (7 + 2) kg over rounds 1–2 ⇒ 22.2 %. Counting the inactive round 3 would
    // read 2 / 109 = 1.8 % and offered_count 3.
    expect(item(res, 'espresso', 'Alfa')).toMatchObject({ offered_count: 2, share: 22.2 })
    expect(names(res, 'espresso'), 'one active offer + one inactive row ⇒ not eligible').not.toContain('Beta')
    expect(typeOf(res, 'filter').orders_count, 'round 4 offered no Filter a friend could order').toBe(2)
    expect(typeOf(res, 'espresso').orders_count).toBe(3)
    expect(res.orders_count, 'the round still COUNTS — only the offer is gone').toBe(4)
    expect(tc.isActiveOffer({ active: 1 })).toBe(true)
    expect(tc.isActiveOffer({ active: 0 })).toBe(false)
    expect(tc.isActiveOffer({}), 'an absent flag fails closed').toBe(false)
  })

  test('OFFERED — an inactive row WITH a counted sale was on offer (removed after somebody ordered it); a cancelled / draft sale proves nothing', () => {
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2), cyc(3)],
      catalog: [cat(10, 'Alfa'), cat(11, 'Beta'), cat(12, 'Gama'), cat(13, 'Delta')],
      offered: [
        ...off(10, 1), ...offOff(10, 2), ...off(11, 1), ...offOff(11, 2, 3), ...off(12, 1, 2, 3),
        ...off(13, 1), ...offOff(13, 2),
      ],
      sales: [
        sale(10, 1, 1), sale(11, 1, 1), sale(12, 1, 2),
        sale(10, 2, 1), sale(12, 2, 3), // Alfa SOLD in round 2 while (later) inactive ⇒ offered
        sale(11, 2, 9, '1kg', 'guest', 'cancelled'), // Beta round 2: only a cancelled guest line
        sale(11, 3, 9, '1kg', 'friend', 'draft'), // Beta round 3: only a draft
        sale(12, 3, 1),
        sale(13, 2, 0), // Delta round 2: a submitted line ordering NOTHING
      ],
    })
    expect(names(res, 'espresso'), 'Delta: a zero-quantity line proves no offer ⇒ one round').not.toContain('Delta')
    expect(item(res, 'espresso', 'Alfa'), 'sold in its inactive round').toMatchObject({ offered_count: 2, share: 25 })
    expect(names(res, 'espresso'), 'Beta: cancelled / draft lines prove no offer ⇒ one round').not.toContain('Beta')
  })

  test('D8 — every other coffee is its own entry: Popayan and Popeye stay TWO coffees', () => {
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog: [cat(11, 'Colombia, Popayan Reserve - Washed'), cat(58, 'Colombia Popeye Washed')],
      offered: [...off(11, 1, 2), ...off(58, 1, 2)],
      sales: [sale(11, 1, 3), sale(58, 1, 1), sale(11, 2, 3), sale(58, 2, 1)],
    })
    expect(names(res, 'espresso')).toEqual(['Colombia, Popayan Reserve - Washed', 'Colombia Popeye Washed'])
    expect(typeOf(res, 'espresso').items.map((i) => i.share)).toEqual([75, 25])
  })

  test('D9 — equal at ONE decimal ⇒ a shared rank, competition ranking (1, 2, 3, 3, 5)', () => {
    // Shares out of 100 kg in each of two rounds: 25.0, 20.0, 18.84, 18.76, 10.4, 7.0.
    const amounts = [['A', 25], ['B', 20], ['C', 18.84], ['D', 18.76], ['E', 10.4], ['F', 7]]
    const catalog = amounts.map(([n], i) => cat(10 + i, `Káva ${n}`))
    const sales = amounts.flatMap(([, kg], i) => [sale(10 + i, 1, kg * 4, '250g'), sale(10 + i, 2, kg * 4, '250g')])
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)], catalog, offered: catalog.flatMap((c) => off(c.id, 1, 2)), sales,
    })
    const items = typeOf(res, 'espresso').items
    expect(items.map((i) => i.name)).toEqual(['Káva A', 'Káva B', 'Káva C', 'Káva D', 'Káva E', 'Káva F'])
    expect(items.map((i) => i.share)).toEqual([25, 20, 18.8, 18.8, 10.4, 7])
    expect(items.map((i) => i.rank)).toEqual([1, 2, 3, 3, 5, 6])
    expect(items.map((i) => i.tied)).toEqual([false, false, true, true, false, false])
  })

  // ~~exactly N, a boundary tie never overflows~~ — PO 2026-11-14: the ORDER stays here,
  // the cut moved to the view (compact = `items.slice(0, top)`, so a boundary tie still
  // never overflows the compact list — §3d).
  test('the order: exact share desc, then more offered rounds, then name (sk collation) — the whole list, a three-way tie included', () => {
    // Six coffees; the 4th–6th places tie EXACTLY. A pair tied on share AND offered
    // count, ordered by Slovak collation: „Cyprus" < „Čad" in sk (č after every c), the
    // opposite of a root-locale comparison.
    const catalog = [
      cat(10, 'Prvá'), cat(11, 'Druhá'), cat(12, 'Tretia'),
      cat(13, 'Čad'), cat(14, 'Cyprus'), // exact tie, same offered count
      // Exact share tie with 13/14 but offered in FEWER rounds — and named to sort FIRST,
      // so only the offered-count key can push it below the other two.
      cat(15, 'Albánska'),
    ]
    const offered = [
      ...off(10, 1, 2, 3), ...off(11, 1, 2, 3), ...off(12, 1, 2, 3),
      ...off(13, 1, 2, 3), ...off(14, 1, 2, 3), ...off(15, 1, 2),
    ]
    // Rounds 1+2 carry everything; round 3 sells nothing, so every share is over the same 2-round total.
    const sales = [
      sale(10, 1, 40), sale(11, 1, 30), sale(12, 1, 20),
      sale(13, 1, 10), sale(14, 1, 10), sale(15, 1, 10),
      sale(10, 2, 40), sale(11, 2, 30), sale(12, 2, 20),
      sale(13, 2, 10), sale(14, 2, 10), sale(15, 2, 10),
    ]
    const res = tc.rankTopCoffees({ cycles: [cyc(1), cyc(2), cyc(3)], catalog, offered, sales })
    const items = typeOf(res, 'espresso').items
    expect(items).toHaveLength(6)
    expect(items.map((i) => i.name)).toEqual(['Prvá', 'Druhá', 'Tretia', 'Cyprus', 'Čad', 'Albánska'])
    expect(items.map((i) => i.rank)).toEqual([1, 2, 3, 4, 4, 4])
    expect(items.map((i) => i.tied)).toEqual([false, false, false, true, true, true])
    expect(items.map((i) => i.offered_count)).toEqual([3, 3, 3, 3, 3, 2])
  })

  // ~~`tied` only among SHOWN entries~~ (review 2026-11-14) — SUPERSEDED the same day by the
  // PO's redesign: nothing is cut here, so the 5th and 6th tie each other in the payload.
  // The property that rule protected („no lone Delené 5. miesto") is now the VIEW's: the
  // compact list renders no tie label at all and the expanded one shows both partners (§3d).
  test('D9 — `tied` is decided over the WHOLE list: a tie that straddles the 5th/6th place marks both', () => {
    // Shares 40, 30, 15, 6, 4.5, 4.5 (of 100 kg per round): the 5th and 6th tie.
    const amounts = [40, 30, 15, 6, 4.5, 4.5]
    const catalog = amounts.map((_, i) => cat(10 + i, `Káva ${'ABCDEF'[i]}`))
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)],
      catalog,
      offered: catalog.flatMap((c) => off(c.id, 1, 2)),
      sales: amounts.flatMap((kg, i) => [sale(10 + i, 1, kg * 4, '250g'), sale(10 + i, 2, kg * 4, '250g')]),
    })
    const items = typeOf(res, 'espresso').items
    expect(items).toHaveLength(6)
    expect(items.map((i) => i.rank)).toEqual([1, 2, 3, 4, 5, 5])
    expect(items.map((i) => i.tied)).toEqual([false, false, false, false, true, true])
  })

  test('D10 — per-type N counts the rounds in which THAT type was on offer; a type that joined later counts from its own first round', () => {
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2), cyc(3), cyc(4)],
      catalog: [cat(10, 'Alfa'), cat(40, 'Geisha', 'Filter Special'), cat(41, 'Sinaloa', 'Filter Special')],
      offered: [...off(10, 1, 2, 3, 4), ...off(40, 3, 4), ...off(41, 4)],
      sales: [sale(10, 1, 1), sale(40, 3, 1), sale(40, 4, 1), sale(41, 4, 1)],
    })
    expect(res.orders_count).toBe(4)
    expect(typeOf(res, 'espresso').orders_count).toBe(4)
    expect(typeOf(res, 'filter_special').orders_count).toBe(2)
    expect(typeOf(res, 'filter').orders_count, 'never offered').toBe(0)
    expect(typeOf(res, 'filter').items).toEqual([])
    // Geisha: 2 of (1 + 2) kg over rounds 3–4.
    expect(item(res, 'filter_special', 'Geisha')).toMatchObject({ share: 66.7, offered_count: 2 })
  })

  test('a coffee with no sales in any of its rounds reads 0 %, never NaN', () => {
    const res = tc.rankTopCoffees({
      cycles: [cyc(1), cyc(2)], catalog: [cat(10, 'Ticho')], offered: off(10, 1, 2), sales: [],
    })
    expect(item(res, 'espresso', 'Ticho').share).toBe(0)
  })

  // ~~the two forms~~ — `ordersGenitiveLabel` left with the sentence that used it (TC-T7).
  test('plural.js — the order-count form this view prints', () => {
    expect([1, 2, 4, 5, 10, 0].map(plural.ordersLabel)).toEqual([
      '1 objednávka', '2 objednávky', '4 objednávky', '5 objednávok', '10 objednávok', '0 objednávok',
    ])
    expect(plural.ordersGenitiveLabel, 'the genitive form has no caller left and is gone').toBeUndefined()
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// §2 THE ROUTE — GET /api/top-coffees
// ═══════════════════════════════════════════════════════════════════════════════
test.describe('§2 GET /api/top-coffees', () => {
  const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  let ctx = null
  let adminToken = ''
  const admin = makeAdmin({ ctx: () => ctx, token: () => adminToken, adopt: (t) => { adminToken = t }, timeout: TIMEOUT })
  let friend = null
  let coffee = null
  const createdCycles = []

  async function makeFriend() {
    const username = `top_${uniq}`.slice(0, 30)
    const created = await admin('/api/friends', { method: 'post', data: { name: `Rebríček ${uniq}`, phone: '0900 000 222' } })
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

  async function top(headers = friend.auth) {
    const res = await ctx.get('/api/top-coffees', { headers })
    expect(res.status(), 'GET /api/top-coffees').toBe(200)
    return res.json()
  }

  // An OPEN round offering `coffee`, with a submitted friend order of 5 × 1 kg of it.
  async function openRoundWithSales(label) {
    const res = await admin('/api/cycles', {
      method: 'post',
      data: { name: `E2E Top ${label} ${uniq}`, type: 'coffee', status: 'open', coffee_product_ids: [coffee.id] },
    })
    expect(res.status(), 'cycle create').toBe(201)
    const cycle = await res.json()
    createdCycles.push(cycle.id)
    const products = await (await ctx.get(`/api/products/cycle/${cycle.id}`)).json()
    const product = products.find((p) => p.source_coffee_product_id === coffee.id)
    expect(product, 'the catalogue coffee was snapshotted into the round').toBeTruthy()
    const put = await ctx.put(`/api/orders/cycle/${cycle.id}/friend/${friend.id}`, {
      headers: friend.auth, data: { items: [{ product_id: product.id, variant: '1kg', quantity: 5 }] },
    })
    expect(put.status(), 'cart saved').toBe(200)
    const sub = await ctx.post(`/api/orders/cycle/${cycle.id}/friend/${friend.id}/submit`, { headers: friend.auth, data: {} })
    expect(sub.status(), 'order submitted').toBe(200)
    return cycle
  }

  async function lock(cycleId) {
    expect((await admin(`/api/cycles/${cycleId}`, { method: 'patch', data: { status: 'locked' } })).status(), 'lock').toBe(200)
  }

  test.beforeAll(async () => {
    ctx = await playwrightRequest.newContext({ baseURL: BASE_URL, timeout: TIMEOUT })
    const login = await ctx.post('/api/admin/login', { data: { password: ADMIN_PASSWORD } })
    expect(login.status(), 'admin login').toBe(200)
    adminToken = (await login.json()).token
    friend = await makeFriend()
  })

  test.afterAll(async () => {
    for (const id of createdCycles) await admin(`/api/cycles/${id}`, { method: 'delete' }).catch(() => {})
    if (coffee) await admin(`/api/coffee-products/${coffee.id}`, { method: 'delete' }).catch(() => {})
    await ctx?.dispose()
  })

  test('401 without any auth, 401 with ONLY an admin token (an admin is not a friend), 401 with a dead Bearer', async () => {
    const anon = await ctx.get('/api/top-coffees')
    expect(anon.status()).toBe(401)
    const adminOnly = await ctx.get('/api/top-coffees', { headers: { 'X-Admin-Token': adminToken } })
    expect(adminOnly.status()).toBe(401)
    // Non-vacuity: that admin token is alive (it does open an admin route).
    expect((await admin('/api/cycles')).status()).toBe(200)
    const dead = await ctx.get('/api/top-coffees', { headers: { Authorization: `Bearer ${'0'.repeat(64)}` } })
    expect(dead.status()).toBe(401)
  })

  test('the legacy shared password is a friend credential too (22 §API: `validateFriendAuth` passes through) — a wrong one 401s', async () => {
    const mode = await (await ctx.get('/api/friends/auth-mode')).json()
    test.skip(mode.authMode !== 'legacy', `target is in ${mode.authMode} mode — no shared password to test`)
    const ok = await ctx.get('/api/top-coffees', { headers: { 'X-Friends-Password': FRIENDS_PASSWORD } })
    expect(ok.status(), 'the seeded shared password').toBe(200)
    expect(await ok.json(), 'the same answer a Bearer session gets').toEqual(await top())
    const wrong = await ctx.get('/api/top-coffees', { headers: { 'X-Friends-Password': `${FRIENDS_PASSWORD}-nope` } })
    expect(wrong.status()).toBe(401)
  })

  test('200 for a friend: no-store, the four types, and a CLOSED key set — shares and counts only (D11)', async () => {
    const res = await ctx.get('/api/top-coffees', { headers: friend.auth })
    expect(res.status()).toBe(200)
    expect(res.headers()['cache-control']).toBe('no-store')
    const body = await res.json()
    expect(Object.keys(body).sort()).toEqual(['orders_count', 'types'])
    expect(Number.isInteger(body.orders_count)).toBe(true)
    expect(body.types.map((t) => t.key)).toEqual(['espresso', 'filter', 'filter_special', 'capsules'])
    let seen = 0
    let longer = 0
    for (const t of body.types) {
      expect(Object.keys(t).sort()).toEqual(['items', 'key', 'label', 'orders_count', 'top'])
      // ~~items.length ≤ top~~ — PO 2026-11-14: `items` is the whole eligible ranking; `top`
      // is how many the compact screen shows. The list is still in rank order.
      expect([5, 3]).toContain(t.top)
      if (t.items.length > t.top) longer += 1
      expect(t.items.map((i) => i.rank), 'ranks never decrease').toEqual([...t.items.map((i) => i.rank)].sort((a, b) => a - b))
      for (const i of t.items) {
        seen += 1
        expect(Object.keys(i).sort()).toEqual(['name', 'note', 'offered_count', 'rank', 'share', 'tied'])
        expect(typeof i.share).toBe('number')
        expect(Math.round(i.share * 10) / 10, 'one decimal').toBe(i.share)
        expect(i.offered_count).toBeGreaterThanOrEqual(2)
        expect(i.offered_count).toBeLessThanOrEqual(t.orders_count)
      }
    }
    // Readability gate: on the gate DB (a scrubbed production copy) the key-set loop above
    // must have walked real rows, or it proved nothing.
    test.info().annotations.push({ type: 'items walked', description: String(seen) })
    expect(seen, 'the gate DB ranks real coffees').toBeGreaterThan(0)
    // …and the uncut list is observable: at least one type ranks more coffees than `top`.
    expect(longer, 'a type with more eligible coffees than `top`').toBeGreaterThan(0)
  })

  test('D1 on the live server: an OPEN round with sales changes nothing; locking it moves the answer; deleting it restores it', async () => {
    const baseline = await top()

    const created = await admin('/api/coffee-products', {
      method: 'post',
      data: { name: `E2E Rebricek ${uniq}`, purpose: 'Espresso', price_1kg: 20, price_250g: 6 },
    })
    expect(created.status(), 'catalogue coffee create').toBe(201)
    coffee = await created.json()

    const c1 = await openRoundWithSales('A')
    expect(await top(), 'an OPEN round with 5 kg sold leaves the ranking byte-identical').toEqual(baseline)

    await lock(c1.id)
    const afterLock = await top()
    expect(afterLock.orders_count, 'a locked round counts').toBe(baseline.orders_count + 1)
    expect(typeOf(afterLock, 'espresso').orders_count).toBe(typeOf(baseline, 'espresso').orders_count + 1)
    expect(names(afterLock, 'espresso'), 'offered once ⇒ not eligible yet (D4)').not.toContain(coffee.name)

    const c2 = await openRoundWithSales('B')
    expect(await top(), 'the second OPEN round changes nothing either').toEqual(afterLock)

    await lock(c2.id)
    const afterSecond = await top()
    const mine = item(afterSecond, 'espresso', coffee.name)
    expect(mine, 'two counted rounds ⇒ ranked').toBeTruthy()
    // It was the only espresso sold in both of its rounds ⇒ 100 %.
    expect(mine).toMatchObject({ rank: 1, share: 100, offered_count: 2, note: null })

    for (const id of createdCycles.splice(0)) {
      expect((await admin(`/api/cycles/${id}`, { method: 'delete' })).status(), 'cycle delete').toBe(204)
    }
    expect(await top(), 'nothing is stored — the answer is computed per request').toEqual(baseline)
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// §3 THE VIEW — `/top-kav` (22 §UC-TC-001..003, TC-T4)
// ═══════════════════════════════════════════════════════════════════════════════
//
// ⚠ EXPECTED VALUES COME FROM THE RESPONSE THE PAGE RECEIVED (`openTop` returns it),
// never from the template's numbers — the suite is target-agnostic and the ranking
// moves with every locked round. Where a claim needs a SHAPE the live data may not
// have (a type with N = 1, a type with no tab, an empty answer, a hostile name), the
// response is MOCKED with `page.route` and the mock is the expectation.
//
// ⚠ The Slovak count forms below are typed INDEPENDENTLY of `lib/plural.js` on
// purpose: importing the app's function as the oracle would make a wrong plural
// agree with itself.
const UI = {
  uniq: `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`,
  ctx: null,
  adminToken: '',
  friend: null,
  seq: 0,
}
const uiAdmin = makeAdmin({ ctx: () => UI.ctx, token: () => UI.adminToken, adopt: (t) => { UI.adminToken = t }, timeout: TIMEOUT })

/** „Top 5 · {N} objednávok" — nominative count (22 §UC-TC-002 item 2). */
const expectedOrders = (n) => (n === 1 ? '1 objednávka' : n >= 2 && n <= 4 ? `${n} objednávky` : `${n} objednávok`)
/** „25,2 %" — Slovak decimal comma, one decimal always, an ORDINARY space before %. */
const expectedShare = (share) => `${share.toFixed(1).replace('.', ',')} %`

const VIEW = 'portal-top-coffees'
const DESKTOP = { width: 1280, height: 900 }
const PHONE = { width: 390, height: 844 }

async function ensureUiFriend() {
  if (UI.friend) return UI.friend
  UI.ctx = await playwrightRequest.newContext({ baseURL: BASE_URL, timeout: TIMEOUT })
  const login = await UI.ctx.post('/api/admin/login', { data: { password: ADMIN_PASSWORD } })
  expect(login.status(), 'admin login').toBe(200)
  UI.adminToken = (await login.json()).token
  // A fresh friend per describe (each one's afterAll drops the cached friend), so the
  // username carries a sequence number — a reused one is a 409 on `admin-username`.
  UI.seq += 1
  const username = `topui${UI.seq}_${UI.uniq}`.slice(0, 30)
  const name = `Rebríček UI ${UI.seq} ${UI.uniq}`
  const created = await uiAdmin('/api/friends', { method: 'post', data: { name, phone: '0900 000 223' } })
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

/** Restore a REAL session from storage (the RD-FL-2 idiom: no card login, no gate). */
async function signInTop(page) {
  const friend = await ensureUiFriend()
  await page.addInitScript((value) => {
    localStorage.clear()
    localStorage.setItem('gorifi_friend_auth', value)
  }, JSON.stringify({
    friendId: friend.id, friendName: friend.name, token: friend.token,
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  }))
  // The landing's round is somebody else's business here: a known OPEN round keeps the
  // closed/locked state modal (which covers the hamburger) from opening by itself.
  await page.route('**/api/friends/cycles*', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify([{
      id: 71_000, name: 'TC4 Round', status: 'open', created_at: '2026-11-01 10:00:00',
      total_friends: 0, expected_date: null, type: 'coffee', plan_note: null,
      opens_at: null, closes_at: null, stage: null, parcel_enabled: 0, parcel_fee: 0,
      hasOrder: false, orderTotal: 0, orderStatus: null, orderKilos: 0, orderItemCount: 0,
      orderPickupName: null, orderPacketa: false, orderPaid: false, orderHandedOver: false,
    }]),
  }))
  return friend
}

/** Answer `GET /api/top-coffees` with `body` (status 200) for the rest of the page's life. */
async function mockTop(page, body) {
  await page.route('**/api/top-coffees', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(body),
  }))
}

/** Go to `/top-kav` and return the ranking exactly as the page received it. */
async function openTop(page) {
  const served = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/top-coffees', { timeout: TIMEOUT })
  await page.goto('/top-kav')
  const res = await served
  expect(res.status(), 'GET /api/top-coffees').toBe(200)
  const body = await res.json()
  await expectLanding(page)
  await expect(page.getByTestId(VIEW)).toBeVisible()
  return body
}

const tabbed = (body) => body.types.filter((t) => t.orders_count > 0)
const items = (page) => page.getByTestId('top-list').getByTestId('top-item')

async function selectTab(page, label) {
  await page.getByRole('tab', { name: label, exact: true }).click()
  await expect(page.getByRole('tab', { name: label, exact: true })).toHaveAttribute('aria-selected', 'true')
}

/** Every entry of the selected type as rendered — rank, name, share (textContent, exact). */
async function renderedEntries(page) {
  return items(page).evaluateAll((els) => els.map((el) => ({
    rank: el.querySelector('[data-testid="top-rank"]')?.textContent ?? null,
    name: el.querySelector('[data-testid="top-name"]')?.textContent ?? null,
    share: el.querySelector('[data-testid="top-share"]')?.textContent ?? null,
    first: el.classList.contains('first'),
    note: el.querySelector('[data-testid="top-note"]')?.textContent ?? null,
    tie: el.querySelector('[data-testid="top-tie"]')?.textContent ?? null,
    offered: el.querySelector('[data-testid="top-offered"]')?.textContent ?? null,
  })))
}

/** A mock ranking entry. */
const entry = (rank, name, share, offered_count, over = {}) => ({ rank, tied: false, name, note: null, share, offered_count, ...over })
const mockType = (key, label, top, orders_count, list) => ({ key, label, top, orders_count, items: list })

test.describe('§3a the drawer row and the route (UC-TC-001)', () => {
  test.use({ viewport: DESKTOP })
  test.afterAll(async () => { await UI.ctx?.dispose(); UI.ctx = null; UI.friend = null })

  test('the row sits after „Zostatok a platby", says its sub, carries the neutral „Nové" badge, and lands on /top-kav with the menu button', async ({ page }) => {
    await signInTop(page)
    let topCalls = 0
    page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/top-coffees') topCalls += 1 })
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
    const at = labels.indexOf('Top 5 káv')
    expect(at, 'the row is in the drawer').toBeGreaterThan(-1)
    expect(labels[at - 1], 'right after the balance row').toBe('Zostatok a platby')
    expect(labels.filter((l) => l === 'Top 5 káv'), 'exactly one such row').toHaveLength(1)
    const row = rows[at]
    expect(row.key).toBe('top')
    expect(row.sub).toBe('Najobľúbenejšie kávy podľa typu')
    if (TOP_COFFEES_NEW_BADGE) {
      expect(row.badge).toBe('Nové')
      const tones = row.badgeClass.split(/\s+/)
      expect(tones, 'the accent tone').toContain('acc')
      // ⚠ On this drawer `danger`/`ok` mean MONEY (the balance row) — a „new" badge must not borrow them.
      expect(tones).not.toContain('danger')
      expect(tones).not.toContain('ok')
      expect(tones).not.toContain('ok-solid')
    } else {
      expect(row.badge, 'the flag is off ⇒ no badge').toBeNull()
    }
    expect(topCalls, 'the landing never reads the ranking').toBe(0)

    await page.keyboard.press('Escape')
    await expect(drawer(page)).toHaveCount(0)
    await menuGo(page, 'Top 5 káv')
    await expect(page).toHaveURL(/\/top-kav$/)
    await expect(page.getByTestId(VIEW)).toBeVisible()
    await expect(page.getByTestId('portal-landing')).toHaveAttribute('data-view', 'top')
    await expect(page.locator('.appbar .titles .s')).toHaveText('Top 5 káv')
    // The hamburger stays; the back chevron is the explainer's alone (UC-TC-001 item 3).
    await expect(page.locator('.appbar [aria-label="Menu"]')).toHaveCount(1)
    await expect(page.locator('.appbar [aria-label="Späť"]')).toHaveCount(0)

    await openMenu(page)
    const on = await drawer(page).locator('.p2-mi.on').evaluateAll((els) => els.map((el) => el.getAttribute('data-menu-item')))
    expect(on, 'the current view\'s row, and only it, is `.on`').toEqual(['top'])
  })

  test('a cold load AND a reload of /top-kav with a restored session render the view; every entry re-reads the ranking', async ({ page }) => {
    await signInTop(page)
    let topCalls = 0
    page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/top-coffees') topCalls += 1 })

    const body = await openTop(page)
    expect(tabbed(body).length, 'the gate DB ranks something').toBeGreaterThan(0)
    await expect(page.getByRole('tablist')).toBeVisible()
    expect(topCalls).toBe(1)

    await page.reload()
    await expectLanding(page)
    await expect(page.getByTestId(VIEW)).toBeVisible()
    await expect(page.getByRole('tablist')).toBeVisible()
    await expect.poll(() => topCalls, { message: 'the reload read it again' }).toBe(2)

    // Away and back through the drawer: §UC-TC-002 item 5 — „re-read on every entry".
    await menuGo(page, 'Moje objednávky')
    await expect(page).toHaveURL(/\/moje-objednavky$/)
    await expect(page.getByTestId(VIEW)).toHaveCount(0)
    await menuGo(page, 'Top 5 káv')
    await expect(page.getByRole('tablist')).toBeVisible()
    await expect.poll(() => topCalls, { message: 'coming back read it again' }).toBe(3)
  })

  test('anonymous /top-kav shows the login state on the SAME url and never asks for the ranking', async ({ page }) => {
    let topCalls = 0
    page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/top-coffees') topCalls += 1 })
    await page.goto('/top-kav')
    await expect(page.getByText('Prihlásenie')).toBeVisible()
    await expectNoLanding(page)
    await expect(page.getByTestId(VIEW)).toHaveCount(0)
    expect(new URL(page.url()).pathname).toBe('/top-kav')
    expect(topCalls).toBe(0)
  })
})

// ── ONE ROW SHAPE, TWO LIST LENGTHS (PO 2026-11-14, 22 §UC-TC-002 item 4) ─────────────
// ~~Desktop shows every detail, a phone has a chevron per row~~ → ~~ONE button swaps the
// compact list for the whole ranking WITH details (bar, full sentence, note, tie label,
// the meaning sentence, the card)~~ — both SUPERSEDED (TC-T7, the PO's third staging look:
// the expanded rows were too tall). On EVERY viewport a row is rank, name, the short
// „v ponuke X z N", share — in BOTH states — and the ONE button under the list
// (`top-expand`, there only when the type has MORE eligible coffees than `top`) ADDS ROWS
// and nothing else. The explanation card has its own door: the „Ako sa to počíta?" link.
// The helpers below are the one place the tests spell either state.
/** What the compact view shows of a type: the first `top` entries. */
const compactOf = (t) => t.items.slice(0, t.top)
/** The row's short text, right after the name — the SAME in both states. */
const expectedShort = (it, t) => `v ponuke ${it.offered_count} z ${t.orders_count}`
const expandBtn = (page) => page.getByTestId('top-expand')
const EXPAND_LABEL = 'Zobraziť všetky kávy'
const COLLAPSE_LABEL = 'Zobraziť menej'
const MEANING = 'Percento ukazuje, akú časť všetkého predaného v tomto type tvorila daná káva – spolu za všetky objednávky, v ktorých bola v ponuke.'
/** The first type the button exists on: more eligible coffees than `top`. */
const expandable = (body) => tabbed(body).find((t) => t.items.length > t.top)

/** Nothing of TC-T6's withdrawn detail block is on the page — in EITHER state. */
async function expectNoDetails(page, where) {
  for (const id of ['top-detail', 'top-note', 'top-tie']) await expect(page.getByTestId(id), `${where}: ${id}`).toHaveCount(0)
  await expect(page.getByTestId('top-list').locator('.tc-bar, .tc-bar-fill, .tc-detail, .tc-meta'), `${where}: no bar / detail`).toHaveCount(0)
}

/** Each rendered row's markup and height — what „the row does not change" is measured on. */
const rowSnapshots = (page) => items(page).evaluateAll((els) => els.map((el) => ({
  html: el.outerHTML, h: Math.round(el.getBoundingClientRect().height * 10) / 10,
})))

/** Press the ONE control until the view is in the wanted state. It belongs to the VIEW,
 *  so it survives a tab switch — a loop over tabs sets it once. ⚠ Call it on a tab whose
 *  type has more than `top` coffees (`expandable()`): elsewhere there is no button. */
async function setExpanded(page, want) {
  const btn = expandBtn(page)
  await expect(btn).toHaveCount(1)
  if ((await btn.getAttribute('aria-expanded')) !== String(want)) await btn.click()
  await expect(btn).toHaveAttribute('aria-expanded', String(want))
}

test.describe('§3b the ranking on a desktop (UC-TC-002, ≥ 768 px)', () => {
  test.use({ viewport: DESKTOP })
  test.afterAll(async () => { await UI.ctx?.dispose(); UI.ctx = null; UI.friend = null })

  test('tabs: one per type with orders, in the API\'s order, first selected, roving tabindex; switching changes the list', async ({ page }) => {
    await signInTop(page)
    const body = await openTop(page)
    const types = tabbed(body)
    expect(types.length, 'at least two types, or switching proves nothing').toBeGreaterThanOrEqual(2)

    const tablist = page.getByRole('tablist')
    await expect(tablist).toHaveCount(1)
    const tabs = tablist.getByRole('tab')
    await expect(tabs).toHaveText(types.map((t) => t.label))
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true')
    for (let i = 1; i < types.length; i++) await expect(tabs.nth(i)).toHaveAttribute('aria-selected', 'false')
    await expect(tabs.first()).toHaveAttribute('tabindex', '0')
    await expect(page.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', await tabs.first().getAttribute('id'))

    // The view opens COMPACT: the first `top` entries of the answer, never the whole list.
    const first = (await renderedEntries(page)).map((e) => e.name)
    expect(first).toEqual(compactOf(types[0]).map((i) => i.name))
    // Pick the first OTHER type whose list differs, so the switch is observable.
    const other = types.slice(1).find((t) => JSON.stringify(compactOf(t).map((i) => i.name)) !== JSON.stringify(first))
    expect(other, 'a second type with a different list').toBeTruthy()
    await selectTab(page, other.label)
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'false')
    await expect(page.getByRole('tab', { name: other.label, exact: true })).toHaveAttribute('tabindex', '0')
    await expect.poll(async () => (await renderedEntries(page)).map((e) => e.name)).toEqual(compactOf(other).map((i) => i.name))

    // Keyboard: ArrowRight moves AND selects (the WAI-ARIA tabs contract the view implements).
    const idx = types.findIndex((t) => t.key === other.key)
    await page.getByRole('tab', { name: other.label, exact: true }).focus()
    await page.keyboard.press('ArrowRight')
    const next = types[(idx + 1) % types.length]
    await expect(page.getByRole('tab', { name: next.label, exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tab', { name: next.label, exact: true })).toBeFocused()
  })

  test('every type, COMPACT then EXPANDED: „Top {top} · {N} objednávok" over the first `top` entries; „Celý rebríček · {N} objednávok" over EVERY entry — the SAME row both times: rank / name / „v ponuke X z N" / „25,2 %" share exactly as the API answered', async ({ page }) => {
    await signInTop(page)
    const body = await openTop(page)
    const compare = (t, seen, want) => {
      expect(seen.length, `${t.key} count`).toBe(want.length)
      seen.forEach((s, i) => {
        expect(s.rank, `${t.key}#${i} rank`).toBe(String(want[i].rank))
        expect(s.name, `${t.key}#${i} name`).toBe(want[i].name)
        // textContent, compared EXACTLY: an NBSP or a dot instead of the comma reds here.
        expect(s.share, `${t.key}#${i} share`).toBe(expectedShare(want[i].share))
        expect(s.share).toMatch(/^\d{1,3},\d %$/)
        expect(s.offered, `${t.key}#${i} offered`).toBe(expectedShort(want[i], t))
        expect(s.first, `${t.key}#${i} highlight`).toBe(want[i].rank === 1)
        expect([s.note, s.tie], `${t.key}#${i}: a row carries no note and no tie label`).toEqual([null, null])
      })
    }

    // ── compact (the default): the cut is the VIEW's — `items.slice(0, top)`.
    let walked = 0
    let cut = 0
    for (const t of tabbed(body)) {
      await selectTab(page, t.label)
      await expect(page.getByTestId('top-line')).toHaveText(`Top ${t.top} · ${expectedOrders(t.orders_count)}`)
      if (!t.items.length) {
        await expect(page.getByTestId('top-list')).toHaveCount(0)
        await expect(expandBtn(page), `${t.key}: nothing to expand`).toHaveCount(0)
        continue
      }
      const want = compactOf(t)
      if (t.items.length > t.top) cut += 1
      // The button exists exactly where it would add a row.
      await expect(expandBtn(page), `${t.key}: button`).toHaveCount(t.items.length > t.top ? 1 : 0)
      await expect(items(page)).toHaveCount(want.length)
      await expectNoDetails(page, `${t.key} compact`)
      compare(t, await renderedEntries(page), want)
      walked += want.length
    }
    expect(walked, 'the compact loop compared real entries').toBeGreaterThan(0)
    expect(cut, 'non-vacuity: some type has MORE eligible coffees than `top`, so the cut cut something').toBeGreaterThan(0)

    // ── expanded: one press, and it holds across the tabs (it is the view's state).
    await selectTab(page, expandable(body).label)
    await setExpanded(page, true)
    let whole = 0
    for (const t of tabbed(body)) {
      await selectTab(page, t.label)
      const more = t.items.length > t.top
      // „Celý rebríček" only where expanding ADDED something; a type with at most `top`
      // coffees (or none) shows the same rows either way and keeps its Top N wording.
      await expect(page.getByTestId('top-line')).toHaveText(`${more ? 'Celý rebríček' : `Top ${t.top}`} · ${expectedOrders(t.orders_count)}`)
      await expect(expandBtn(page), `${t.key}: button`).toHaveCount(more ? 1 : 0)
      if (!t.items.length) {
        await expect(page.getByTestId('top-list')).toHaveCount(0)
        continue
      }
      if (more) await expect(expandBtn(page), `${t.key}: still expanded after the tab switch`).toHaveAttribute('aria-expanded', 'true')
      await expect(items(page)).toHaveCount(t.items.length)
      await expectNoDetails(page, `${t.key} expanded`)
      compare(t, await renderedEntries(page), t.items)
      whole += t.items.length
    }
    expect(whole, 'the expanded loop compared MORE entries than the compact one').toBeGreaterThan(walked)
  })

  // ~~the D7 note and „Delené N. miesto" are DETAILS — absent compact, expanded on exactly
  // the entries the API marked~~ — WITHDRAWN with the detail block (TC-T7): the API still
  // marks them (`note`, `tied` — the closed key set is §2's), the view renders neither.
  test('rank 1 is highlighted (accent rank box); the D7 note and „Delené N. miesto" are rendered in NEITHER state although the API marks them — a tie reads off the repeated rank number', async ({ page }) => {
    await signInTop(page)
    const body = await openTop(page)
    const types = tabbed(body)

    // ── rank-1 highlight: the first entry's rank box is painted differently from rank 2's.
    const withTwo = types.find((t) => t.items.length >= 2 && t.items[1].rank !== 1)
    expect(withTwo, 'a type whose second entry is not also rank 1').toBeTruthy()
    await selectTab(page, withTwo.label)
    const bg = await items(page).evaluateAll((els) => els.slice(0, 2).map((el) =>
      getComputedStyle(el.querySelector('[data-testid="top-rank"]')).backgroundColor))
    const accent = await page.getByTestId(VIEW).evaluate((el) => {
      const probe = document.createElement('span')
      probe.style.backgroundColor = 'var(--accent)'
      el.appendChild(probe)
      const c = getComputedStyle(probe).backgroundColor
      probe.remove()
      return c
    })
    expect(bg[0], 'rank 1 wears the accent').toBe(accent)
    expect(bg[1], 'rank 2 does not').not.toBe(accent)

    // ── non-vacuity: the answer DOES carry a D7 note and a tie (the gate DB has both).
    const noted = types.find((t) => t.items.some((i) => i.note))
    expect(noted, 'the answer carries a D7 note somewhere (Brazil Caramelo)').toBeTruthy()
    expect(noted.items.find((i) => i.note).note).toBe('Všetky praženia spolu')
    const mixed = types.find((t) => t.items.some((i) => i.tied) && t.items.some((i) => !i.tied))
    expect(mixed, 'the answer has a type with both a tie and an untied entry').toBeTruthy()

    const neither = async (state, count) => {
      for (const t of [noted, mixed]) {
        await selectTab(page, t.label)
        await expect(items(page)).toHaveCount(count(t))
        await expectNoDetails(page, `${t.key} ${state}`)
        await expect(page.getByTestId('top-list'), `${t.key} ${state}: no note text`).not.toContainText('Všetky praženia spolu')
        await expect(page.getByTestId('top-list'), `${t.key} ${state}: no tie text`).not.toContainText(/Delené/i)
      }
    }
    await neither('compact', (t) => compactOf(t).length)
    await selectTab(page, expandable(body).label)
    await setExpanded(page, true)
    await neither('expanded', (t) => t.items.length)

    // What is left of a tie on the screen: both entries wear the SAME rank number.
    await selectTab(page, mixed.label)
    const ranks = (await renderedEntries(page)).map((e) => e.rank)
    expect(ranks).toEqual(mixed.items.map((i) => String(i.rank)))
    expect(new Set(ranks).size, 'a repeated rank number is on the screen').toBeLessThan(ranks.length)
  })

  // ~~desktop: the detail is visible without interaction and there is no chevron /
  // disclosure button~~ → ~~pressed, every row carries its bar + sentence~~ — both
  // SUPERSEDED (PO 2026-11-14). What survives: NOTHING INSIDE THE LIST is a control, and
  // (TC-T7) the button changes the NUMBER of rows only — never a row.
  test('desktop opens COMPACT too: no control inside the list, ONE „Zobraziť všetky kávy" button under it; pressed, it ADDS rows and nothing else — the first `top` rows are byte-identical and as tall as before, no card, no sentence; a centred ≤ 760 px column', async ({ page }) => {
    await signInTop(page)
    const body = await openTop(page)
    const t = expandable(body)
    expect(t, 'a type with more eligible coffees than `top`').toBeTruthy()
    await selectTab(page, t.label)
    const list = page.getByTestId('top-list')
    const nothingClickable = async (state) => {
      await expect(list.locator('[aria-expanded]'), `${state}: no disclosure in the list`).toHaveCount(0)
      await expect(list.getByRole('button'), `${state}: no button in the list`).toHaveCount(0)
      await expect(list.locator('.tc-chev'), `${state}: no chevron in the list`).toHaveCount(0)
    }
    // Everything of the view OUTSIDE the list and the button — the heading, the link, the
    // tabs: the press may not touch any of it. (`top-line` is the one sanctioned change.)
    const around = () => page.getByTestId(VIEW).evaluate((root) => {
      const clone = root.cloneNode(true)
      for (const sel of ['[data-testid="top-list"]', '[data-testid="top-expand"]', '[data-testid="top-line"]']) clone.querySelector(sel)?.remove()
      return clone.innerHTML
    })

    await expect(items(page)).toHaveCount(t.top)
    await nothingClickable('compact')
    await expectNoDetails(page, 'compact')
    await expect(page.getByTestId('top-meaning')).toHaveCount(0)
    await expect(page.getByTestId('top-how'), 'the explanation has its own door').toHaveCount(0)
    const before = await rowSnapshots(page)
    const aroundBefore = await around()

    const btn = expandBtn(page)
    await expect(btn).toHaveCount(1)
    await expect(btn).toHaveText(EXPAND_LABEL)
    await expect(btn).toHaveAttribute('aria-expanded', 'false')
    await expect(btn).toHaveAttribute('aria-controls', await list.getAttribute('id'))
    // …under the list, inside the panel — never between the tabs and the first row.
    expect(await page.getByTestId('top-panel').evaluate((panel) => {
      const l = panel.querySelector('[data-testid="top-list"]'), b = panel.querySelector('[data-testid="top-expand"]')
      return !!l && !!b && !!(l.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) && !l.contains(b)
    }), 'the button follows the list').toBe(true)

    await btn.click()
    await expect(btn).toHaveAttribute('aria-expanded', 'true')
    await expect(btn).toHaveText(COLLAPSE_LABEL)
    await expect(items(page)).toHaveCount(t.items.length)
    await nothingClickable('expanded')
    await expectNoDetails(page, 'expanded')
    // ONE offered text per row, the short one, on the added rows too.
    await expect(page.getByTestId('top-offered')).toHaveCount(t.items.length)
    for (const i of [0, t.top, t.items.length - 1]) {
      await expect(items(page).nth(i).getByTestId('top-offered'), `#${i}`).toHaveText(expectedShort(t.items[i], t))
    }
    // THE PO'S ASK: the rows that were there are the SAME rows — markup and height.
    const after = await rowSnapshots(page)
    expect(after.slice(0, t.top), 'the first `top` rows did not change').toEqual(before)
    // …and an added one-line row is exactly as tall as a compact one-line row.
    const oneLine = Math.min(...before.map((r) => r.h))
    expect(Math.min(...after.slice(t.top).map((r) => r.h)), 'an added row has the compact row\'s height').toBe(oneLine)
    // Nothing else moved in: no sentence, no card, and the rest of the view is untouched.
    await expect(page.getByTestId('top-meaning')).toHaveCount(0)
    await expect(page.getByTestId('top-how')).toHaveCount(0)
    expect(await around(), 'nothing outside the list, the line and the button changed').toBe(aroundBefore)

    const geo = await page.getByTestId(VIEW).evaluate((el) => {
      const r = el.getBoundingClientRect()
      const p = el.parentElement.getBoundingClientRect()
      return { w: r.width, left: r.left - p.left, right: p.right - r.right }
    })
    expect(geo.w).toBeLessThanOrEqual(760)
    expect(geo.w, 'the column is not collapsed').toBeGreaterThan(600)
    expect(Math.abs(geo.left - geo.right), 'centred').toBeLessThanOrEqual(2)
  })

  test('mocked shapes: a type with N = 0 has no tab, N = 1 / 3 / 21 spell their plurals, a type with no eligible coffee shows the line + the empty sentence, Kapsule is Top 3; the ONE control moves the cut and nothing else', async ({ page }) => {
    await signInTop(page)
    await mockTop(page, {
      orders_count: 21,
      types: [
        // SIX eligible entries under a Top 5: the sixth exists only expanded. The tie sits
        // ACROSS the cut (ranks 5/5), the note on rank 1 — both are API facts the view
        // no longer prints.
        mockType('espresso', 'Espresso', 5, 3, [
          entry(1, 'Mock Alfa', 60, 3, { note: 'Všetky praženia spolu' }), entry(2, 'Mock Beta', 40, 2),
          entry(3, 'Mock Gama', 30, 2), entry(4, 'Mock Delta', 20, 3),
          entry(5, 'Mock Epsilon', 10, 2, { tied: true }), entry(5, 'Mock Zeta', 10, 2, { tied: true }),
        ]),
        mockType('filter', 'Filter', 5, 1, []),
        mockType('filter_special', 'Filter Special', 5, 0, []),
        mockType('capsules', 'Kapsule', 3, 21, [
          entry(1, 'Mock Kapsula', 7.25, 21), entry(2, 'Mock K2', 5, 2), entry(3, 'Mock K3', 0, 1), entry(4, 'Mock K4', 0, 2),
        ]),
      ],
    })
    await page.goto('/top-kav')
    await expect(page.getByRole('tablist')).toBeVisible()
    await expect(page.getByRole('tab')).toHaveText(['Espresso', 'Filter', 'Kapsule'])
    await expect(page.getByRole('tab', { name: 'Filter Special', exact: true })).toHaveCount(0)

    // ── Espresso, compact.
    await expect(page.getByTestId('top-line')).toHaveText('Top 5 · 3 objednávky')
    await expect(items(page)).toHaveCount(5)
    await expect(items(page).getByTestId('top-name')).toHaveText(['Mock Alfa', 'Mock Beta', 'Mock Gama', 'Mock Delta', 'Mock Epsilon'])
    await expect(items(page).first().getByTestId('top-offered')).toHaveText('v ponuke 3 z 3')
    await expect(items(page).nth(1).getByTestId('top-offered')).toHaveText('v ponuke 2 z 3')
    // ~~22 §UC-TC-002 item 2a: the meaning sentence above a non-empty list~~ — the list
    // carries no sentence, no note, no tie label; the sentence is the CARD's lead now.
    await expect(page.getByTestId('top-meaning')).toHaveCount(0)
    await expectNoDetails(page, 'espresso compact')
    await expect(page.getByTestId('top-how')).toHaveCount(0)

    // ── Filter: orders, but no eligible coffee — no list, no button; the card is the
    //    page's content there, with its lead sentence.
    await selectTab(page, 'Filter')
    await expect(page.getByTestId('top-line')).toHaveText('Top 5 · 1 objednávka')
    await expect(page.getByTestId('top-empty')).toHaveText('Rebríček sa zobrazí, keď budú aspoň dve uzavreté objednávky.')
    await expect(page.getByTestId('top-list')).toHaveCount(0)
    await expect(expandBtn(page)).toHaveCount(0)
    await expect(page.getByTestId('top-how'), 'no ranking ⇒ the explanation is shown').toBeVisible()
    await expect(page.getByTestId('top-how').getByTestId('top-meaning')).toHaveText(MEANING)

    // ── Kapsule: Top 3 of four.
    await selectTab(page, 'Kapsule')
    await expect(page.getByTestId('top-line')).toHaveText('Top 3 · 21 objednávok')
    await expect(items(page)).toHaveCount(3)
    await expect(page.getByTestId('top-how'), 'the card left with the empty tab').toHaveCount(0)
    // 7.25 is not a one-decimal value the API would send, but the view must still print ONE decimal.
    await expect(items(page).first().getByTestId('top-share')).toHaveText('7,3 %')
    await expect(items(page).nth(1).getByTestId('top-share')).toHaveText('5,0 %')
    await expect(items(page).nth(2).getByTestId('top-share')).toHaveText('0,0 %')
    await expect(items(page).first().getByTestId('top-offered')).toHaveText('v ponuke 21 z 21')

    // ── expanded: the fourth capsule — the same short text on every row, old and new.
    await setExpanded(page, true)
    await expect(expandBtn(page)).toHaveText(COLLAPSE_LABEL)
    await expect(page.getByTestId('top-line')).toHaveText('Celý rebríček · 21 objednávok')
    await expect(items(page)).toHaveCount(4)
    await expect(items(page).nth(3).getByTestId('top-name')).toHaveText('Mock K4')
    await expect(items(page).getByTestId('top-offered')).toHaveText(['v ponuke 21 z 21', 'v ponuke 2 z 21', 'v ponuke 1 z 21', 'v ponuke 2 z 21'])

    // ── Espresso's sixth entry — and nothing but it.
    await selectTab(page, 'Espresso')
    await expect(page.getByTestId('top-line')).toHaveText('Celý rebríček · 3 objednávky')
    await expect(items(page)).toHaveCount(6)
    await expect(items(page).nth(5).getByTestId('top-name')).toHaveText('Mock Zeta')
    await expect(items(page).nth(5).getByTestId('top-offered')).toHaveText('v ponuke 2 z 3')
    // The tie across the cut is two rows wearing „5".
    await expect(items(page).getByTestId('top-rank')).toHaveText(['1', '2', '3', '4', '5', '5'])
    await expectNoDetails(page, 'espresso expanded')
    await expect(page.getByTestId('top-list')).not.toContainText('Všetky praženia spolu')
    await expect(page.getByTestId('top-list')).not.toContainText(/Delené/i)
    await expect(page.getByTestId('top-meaning')).toHaveCount(0)
    await expect(page.getByTestId('top-how'), 'the button brings no card').toHaveCount(0)

    // An empty type while expanded: there is no list to be „whole".
    await selectTab(page, 'Filter')
    await expect(page.getByTestId('top-line')).toHaveText('Top 5 · 1 objednávka')
    await expect(expandBtn(page)).toHaveCount(0)

    // ── and back: the sixth entry leaves, the five stay as they were.
    await selectTab(page, 'Espresso')
    await setExpanded(page, false)
    await expect(expandBtn(page)).toHaveText(EXPAND_LABEL)
    await expect(page.getByTestId('top-line')).toHaveText('Top 5 · 3 objednávky')
    await expect(items(page)).toHaveCount(5)
    await expect(page.getByTestId('top-how')).toHaveCount(0)
  })

  // TC-T7: the button ADDS rows — so where there is no row to add, there is no button.
  test('mocked: a type with at most `top` eligible coffees has NO button (exactly `top` is the boundary) and stays a „Top N" while another type is expanded', async ({ page }) => {
    await signInTop(page)
    const five = [entry(1, 'Mock A', 50, 3), entry(2, 'Mock B', 40, 3), entry(3, 'Mock C', 30, 2), entry(4, 'Mock D', 20, 2), entry(5, 'Mock E', 10, 2)]
    await mockTop(page, {
      orders_count: 4,
      types: [
        mockType('espresso', 'Espresso', 5, 4, five),                                  // exactly `top`
        mockType('filter', 'Filter', 5, 4, [...five, entry(6, 'Mock F', 5, 2)]),         // one more
        mockType('filter_special', 'Filter Special', 5, 4, five.slice(0, 2)),          // fewer
        mockType('capsules', 'Kapsule', 3, 4, five.slice(0, 3)),                       // exactly `top` (3)
      ],
    })
    await page.goto('/top-kav')
    await expect(page.getByRole('tab')).toHaveCount(4)
    const noButton = async (label, line, count) => {
      await selectTab(page, label)
      await expect(page.getByTestId('top-line'), label).toHaveText(line)
      await expect(items(page), label).toHaveCount(count)
      await expect(expandBtn(page), `${label}: nothing to add ⇒ no button`).toHaveCount(0)
    }
    const walk = async () => {
      await noButton('Espresso', 'Top 5 · 4 objednávky', 5)
      await noButton('Filter Special', 'Top 5 · 4 objednávky', 2)
      await noButton('Kapsule', 'Top 3 · 4 objednávky', 3)
    }
    await walk()
    await selectTab(page, 'Filter')
    await expect(items(page)).toHaveCount(5)
    await setExpanded(page, true)
    await expect(items(page)).toHaveCount(6)
    await expect(page.getByTestId('top-line')).toHaveText('Celý rebríček · 4 objednávky')
    // Expanded is the VIEW's state — and the other three types still read exactly as before.
    await walk()
    await selectTab(page, 'Filter')
    await expect(expandBtn(page)).toHaveAttribute('aria-expanded', 'true')
    await expect(items(page)).toHaveCount(6)
  })

  test('mocked: an answer with no counted order at all ⇒ the empty sentence alone, no tabs, no line', async ({ page }) => {
    await signInTop(page)
    await mockTop(page, {
      orders_count: 0,
      types: [
        mockType('espresso', 'Espresso', 5, 0, []), mockType('filter', 'Filter', 5, 0, []),
        mockType('filter_special', 'Filter Special', 5, 0, []), mockType('capsules', 'Kapsule', 3, 0, []),
      ],
    })
    await page.goto('/top-kav')
    await expect(page.getByTestId('top-empty')).toHaveText('Rebríček sa zobrazí, keď budú aspoň dve uzavreté objednávky.')
    await expect(page.getByRole('tablist')).toHaveCount(0)
    await expect(page.getByTestId('top-line')).toHaveCount(0)
    await expect(page.getByTestId('top-error')).toHaveCount(0)
    await expect(expandBtn(page)).toHaveCount(0)
    // ~~The explanation card is there in every state~~ → ~~…and beside the EXPANDED
    // ranking~~ — it is there wherever there is NO ranking on screen (here) and wherever
    // the friend opened it with the link; the button never brings it (TC-T7).
    await expect(page.getByTestId('top-how')).toBeVisible()
    await expect(page.getByTestId('top-how').getByTestId('top-meaning')).toHaveText(MEANING)
  })
})

test.describe('§3c states: loading, error + retry (UC-TC-002 item 5)', () => {
  test.use({ viewport: DESKTOP })
  test.afterAll(async () => { await UI.ctx?.dispose(); UI.ctx = null; UI.friend = null })

  test('loading: while the answer is HELD the view says so and shows no list; releasing it renders the ranking', async ({ page }) => {
    await signInTop(page)
    // ⚠ The hold is a GATE the test opens, not a timer — it outlasts `expect.timeout`
    // by construction, so no assertion below can watch the answer land and pass late.
    let release
    const gate = new Promise((r) => { release = r })
    let held = 0
    await page.route('**/api/top-coffees', async (route) => { held += 1; await gate; await route.continue() })
    await page.goto('/top-kav')
    await expect(page.getByTestId('top-loading')).toHaveText('Načítavam rebríček…')
    await expect.poll(() => held).toBe(1)
    await expect(page.getByRole('tablist')).toHaveCount(0)
    await expect(page.getByTestId('top-error')).toHaveCount(0)
    await expect(page.getByTestId('top-empty')).toHaveCount(0)
    await expect(expandBtn(page)).toHaveCount(0)
    release()
    await expect(page.getByRole('tablist')).toBeVisible()
    await expect(page.getByTestId('top-loading')).toHaveCount(0)
    // …and what it renders is the COMPACT state: a Top N line, never „Celý rebríček".
    await expect(page.getByTestId('top-line')).toHaveText(/^Top \d+ · /)
    await expect(page.getByTestId('top-how'), 'no card beside a ranking').toHaveCount(0)
  })

  test('error: a failed read shows „Rebríček sa nepodarilo načítať." with „Skúsiť znova", and the retry renders the ranking', async ({ page }) => {
    await signInTop(page)
    let calls = 0
    await page.route('**/api/top-coffees', async (route) => {
      calls += 1
      if (calls === 1) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) })
      return route.continue()
    })
    await page.goto('/top-kav')
    const alert = page.getByTestId('top-error')
    await expect(alert).toBeVisible()
    await expect(alert).toHaveAttribute('role', 'alert')
    await expect(alert).toContainText('Rebríček sa nepodarilo načítať.')
    // The server's message is never echoed to the friend.
    await expect(alert).not.toContainText('boom')
    await expect(page.getByRole('tablist')).toHaveCount(0)
    const retry = alert.getByRole('button', { name: 'Skúsiť znova', exact: true })
    await expect(retry).toBeEnabled()
    await retry.click()
    await expect(page.getByRole('tablist')).toBeVisible()
    await expect(alert).toHaveCount(0)
    expect(calls, 'exactly one retry request').toBe(2)
  })
})

test.describe('§3d the ranking on a phone (≈ 390 px)', () => {
  test.use({ viewport: PHONE })
  test.afterAll(async () => { await UI.ctx?.dispose(); UI.ctx = null; UI.friend = null })

  // ~~rows are collapsed by default; the chevron row toggles `aria-expanded`~~ → ~~the ONE
  // button swaps the whole list for rows with bar + „V ponuke v X z N objednávok"~~ — both
  // SUPERSEDED (TC-T7, PO 2026-11-14): the button ADDS rows; a row is the same row before
  // and after the press.
  test('compact by default: exactly `top` plain rows, each with the short „v ponuke X z N"; the ONE button adds the rest of the ranking — the same rows, as tall as before, nothing else — and back, keeping the button in sight', async ({ page }) => {
    await signInTop(page)
    const body = await openTop(page)
    const t = expandable(body)
    expect(t, 'a type with more eligible coffees than `top`, or expanding adds no row').toBeTruthy()
    await selectTab(page, t.label)
    const list = page.getByTestId('top-list')

    await expect(items(page)).toHaveCount(t.top)
    await expect(list.getByRole('button')).toHaveCount(0)
    await expect(list.locator('[aria-expanded]')).toHaveCount(0)
    await expectNoDetails(page, 'compact')
    await expect(page.getByTestId('top-offered')).toHaveCount(t.top)
    for (let i = 0; i < t.top; i++) {
      await expect(items(page).nth(i).getByTestId('top-offered')).toHaveText(expectedShort(t.items[i], t))
      await expect(items(page).nth(i).getByTestId('top-share')).toHaveText(expectedShare(t.items[i].share))
    }
    const before = await rowSnapshots(page)

    const btn = expandBtn(page)
    await expect(btn).toHaveText(EXPAND_LABEL)
    await expect(btn).toHaveAttribute('aria-expanded', 'false')
    await btn.click()
    await expect(btn).toHaveAttribute('aria-expanded', 'true')
    await expect(btn).toHaveText(COLLAPSE_LABEL)
    await expect(page.getByTestId('top-line')).toHaveText(`Celý rebríček · ${expectedOrders(t.orders_count)}`)
    await expect(items(page)).toHaveCount(t.items.length)
    // ONE offered text per row, and it is the SHORT one on the old rows and the new.
    await expect(page.getByTestId('top-offered')).toHaveCount(t.items.length)
    await expect(list.locator('.tc-avail')).toHaveCount(t.items.length)
    for (const i of [0, t.top, t.items.length - 1]) {
      await expect(items(page).nth(i).getByTestId('top-offered'), `#${i}`).toHaveText(expectedShort(t.items[i], t))
      await expect(items(page).nth(i).getByTestId('top-share'), `#${i}`).toHaveText(expectedShare(t.items[i].share))
    }
    // THE PO'S ASK: the element's size does not change — the first `top` rows are the
    // same markup at the same height; no bar, no sentence, no card came with the press.
    expect((await rowSnapshots(page)).slice(0, t.top), 'the first `top` rows did not change').toEqual(before)
    await expectNoDetails(page, 'expanded')
    await expect(list.getByRole('button')).toHaveCount(0)
    await expect(page.getByTestId('top-meaning')).toHaveCount(0)
    await expect(page.getByTestId('top-how')).toHaveCount(0)

    // Collapsing from the foot of a long list keeps the control in sight.
    await btn.scrollIntoViewIfNeeded()
    await btn.click()
    await expect(btn).toHaveAttribute('aria-expanded', 'false')
    await expect(items(page)).toHaveCount(t.top)
    expect(await rowSnapshots(page), 'and back: the same rows again').toEqual(before)
    await expect(page.getByTestId('top-how')).toHaveCount(0)
    await expect(btn).toBeInViewport()
  })

  // ~~phone: the tie label and the D7 note live INSIDE the detail — hidden collapsed, shown
  // expanded~~ — there is no detail any more (TC-T7; §3b pins that neither is rendered).
  // What a phone has to prove is the PO's ask of 2026-11-14: the „v ponuke" fact costs
  // the row no line.
  test('the short „v ponuke X z N" is smaller + lighter than the name, a SIBLING of it, on the name\'s own line when it fits and wrapping as ONE unit when it does not', async ({ page }) => {
    await signInTop(page)
    const long = 'Colombia El Capitolio Strawberry Cocktail Extra Long Name Washed Natural'
    await mockTop(page, {
      orders_count: 10,
      types: [
        mockType('espresso', 'Espresso', 5, 10, [entry(1, 'Mock Alfa', 60, 4), entry(2, long, 40, 10)]),
        mockType('filter', 'Filter', 5, 0, []), mockType('filter_special', 'Filter Special', 5, 0, []),
        mockType('capsules', 'Kapsule', 3, 0, []),
      ],
    })
    await page.goto('/top-kav')
    await expect(items(page)).toHaveCount(2)
    const read = (i) => items(page).nth(i).evaluate((li) => {
      const name = li.querySelector('[data-testid="top-name"]')
      const avail = li.querySelector('[data-testid="top-offered"]')
      const row = li.querySelector('[data-testid="top-row"]')
      const n = name.getBoundingClientRect(), a = avail.getBoundingClientRect(), r = row.getBoundingClientRect()
      const ns = getComputedStyle(name), as = getComputedStyle(avail)
      return {
        nameText: name.textContent, availText: avail.textContent,
        inName: name.contains(avail), sameParent: name.parentElement === avail.parentElement,
        follows: !!(name.compareDocumentPosition(avail) & Node.DOCUMENT_POSITION_FOLLOWING),
        nameSize: parseFloat(ns.fontSize), availSize: parseFloat(as.fontSize),
        nameWeight: Number(ns.fontWeight), availWeight: Number(as.fontWeight),
        nameColor: ns.color, availColor: as.color,
        availRects: avail.getClientRects().length,
        nameLines: Math.round(n.height / parseFloat(ns.lineHeight) || 1),
        // one line ⇔ the two boxes overlap vertically and the short text starts right of the name
        sameLine: a.top < n.bottom && a.bottom > n.top && a.left >= n.right - 1,
        gap: a.left - n.right, rowH: r.height, availBottom: a.bottom, rowBottom: r.bottom,
      }
    })

    const short = await read(0)
    expect(short.nameText, 'the name is the catalogue\'s text and nothing else').toBe('Mock Alfa')
    expect(short.availText).toBe('v ponuke 4 z 10')
    expect(short.inName).toBe(false)
    expect(short.sameParent).toBe(true)
    expect(short.follows).toBe(true)
    expect(short.availSize, 'smaller than the name').toBeLessThan(short.nameSize)
    expect(short.availSize).toBe(12)
    expect(short.nameWeight).toBe(700)
    expect(short.availWeight, 'lighter than the name').toBe(400)
    expect(short.availColor, 'dimmer than the name').not.toBe(short.nameColor)
    expect(short.sameLine, 'a short name: the text sits on the name\'s line').toBe(true)
    expect(short.gap, 'a word space apart, not glued and not pushed away').toBeGreaterThan(1)
    expect(short.gap).toBeLessThan(12)

    const wrapped = await read(1)
    expect(wrapped.nameText).toBe(long)
    expect(wrapped.availText).toBe('v ponuke 10 z 10')
    expect(wrapped.nameLines, 'non-vacuity: this name really wraps at 390 px').toBeGreaterThan(1)
    expect(wrapped.availRects, 'the short text never breaks in the middle').toBe(1)
    expect(wrapped.availBottom, 'and stays inside its row').toBeLessThanOrEqual(wrapped.rowBottom)
    // The whole point: a one-line row stays one line tall (50 px min-height + borders).
    expect(short.rowH, 'the compact row of a short name is one line tall').toBeLessThan(60)
    expect(wrapped.rowH).toBeGreaterThan(short.rowH)
  })

  test('the tab strip is ONE row that scrolls rather than wraps (all four types, 320 px)', async ({ page }) => {
    // Mocked so all FOUR tabs exist whatever the target's data, and 320 px so they cannot fit.
    await page.setViewportSize({ width: 320, height: 700 })
    await signInTop(page)
    const one = [entry(1, 'Mock Alfa', 60, 2), entry(2, 'Mock Beta', 40, 2)]
    await mockTop(page, {
      orders_count: 4,
      types: [
        mockType('espresso', 'Espresso', 5, 4, one), mockType('filter', 'Filter', 5, 4, one),
        mockType('filter_special', 'Filter Special', 5, 2, one), mockType('capsules', 'Kapsule', 3, 4, one),
      ],
    })
    await page.goto('/top-kav')
    const strip = page.getByRole('tablist')
    await expect(strip.getByRole('tab')).toHaveCount(4)
    const measure = () => strip.evaluate((el) => {
      const tabs = [...el.querySelectorAll('[role="tab"]')]
      const cs = getComputedStyle(el)
      return {
        tops: [...new Set(tabs.map((t) => Math.round(t.getBoundingClientRect().top)))],
        wrap: cs.flexWrap, ox: cs.overflowX, scroll: el.scrollWidth, client: el.clientWidth, left: el.scrollLeft,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }
    })
    const m = await measure()
    expect(m.tops, 'every tab on one line').toHaveLength(1)
    expect(m.wrap).toBe('nowrap')
    expect(['auto', 'scroll']).toContain(m.ox)
    expect(m.scroll, 'non-vacuity: at 320 px the four tabs do NOT fit, so the strip has to scroll').toBeGreaterThan(m.client)
    expect(m.docOverflow, 'the page itself does not scroll sideways').toBeLessThanOrEqual(0)
    // Selecting the last tab scrolls the STRIP (not the page) to it.
    const last = strip.getByRole('tab', { name: 'Kapsule', exact: true })
    await last.click()
    await expect(last).toHaveAttribute('aria-selected', 'true')
    await expect(last).toBeInViewport({ ratio: 1 })
    expect((await measure()).left, 'the strip scrolled').toBeGreaterThan(0)
  })

  // ~~The link EXPANDS the ranking and brings the card~~ — SUPERSEDED (TC-T7): the card is
  // its OWN disclosure. The link opens it and jumps to it; it never changes the list, and
  // the button never brings or removes the card.
  test('„Ako sa to počíta?" OPENS the #vypocet card and brings it into view WITHOUT touching the list; the button then adds rows and the card stays; the card leads with the meaning sentence, then the three steps, the example and the four „Dobré vedieť" lines', async ({ page }) => {
    // A small phone, short enough that the card starts below the fold even under the
    // COMPACT list — so a card that is on screen after the click was SCROLLED to.
    await page.setViewportSize({ width: 375, height: 560 })
    await signInTop(page)
    const body = await openTop(page)
    const t = expandable(body)
    expect(t, 'a type with more eligible coffees than `top`').toBeTruthy()
    await selectTab(page, t.label)
    const card = page.locator('#vypocet')
    // ~~the heading starts below the fold~~ — beside a ranking the card does not exist at
    // all until it is asked for; the link is what brings it.
    await expect(card, 'no card until asked for').toHaveCount(0)
    await expect(expandBtn(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(items(page)).toHaveCount(t.top)
    const link = page.getByRole('link', { name: 'Ako sa to počíta?', exact: true })
    await expect(link).toHaveAttribute('href', '#vypocet')
    // 22 §UC-TC-003 (as amended 2026-11-14): the link sits under the page HEADING, as in
    // the prototype — before the tabs and the list, not under them.
    const order = await page.getByTestId(VIEW).evaluate((root) => {
      const pos = (a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
      const h1 = root.querySelector('h1'), a = root.querySelector('[data-testid="top-how-link"]')
      const tabs = root.querySelector('[role="tablist"]'), list = root.querySelector('[data-testid="top-list"]')
      return { afterH1: !!pos(h1, a), beforeTabs: !!pos(a, tabs), beforeList: !!pos(a, list) }
    })
    expect(order).toEqual({ afterH1: true, beforeTabs: true, beforeList: true })
    const before = await rowSnapshots(page)
    await link.click()
    // The card is there and on screen…
    await expect(card).toHaveCount(1)
    const heading = card.getByRole('heading', { name: 'Ako sa to počíta', exact: true })
    await expect(heading).toBeInViewport()
    // …and it is really VISIBLE there — not tucked under the appbar (a sticky header
    // would cover a `block: 'start'` target): the topmost element at the heading's
    // centre is the heading itself.
    const onTop = () => heading.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + Math.min(20, r.width / 2), r.top + r.height / 2)
      return !!hit && (hit === el || el.contains(hit))
    })
    await expect.poll(onTop, { message: 'the heading is on top after the jump' }).toBe(true)
    expect(new URL(page.url()).pathname, 'the jump stays on the view').toBe('/top-kav')
    await expect(page.getByTestId(VIEW)).toBeVisible()
    // …and the LIST is exactly what it was: still compact, the same rows, the same line.
    await expect(expandBtn(page), 'the link is not the button').toHaveAttribute('aria-expanded', 'false')
    await expect(items(page)).toHaveCount(t.top)
    await expect(page.getByTestId('top-line')).toHaveText(`Top ${t.top} · ${expectedOrders(t.orders_count)}`)
    expect(await rowSnapshots(page), 'the rows did not change').toEqual(before)
    await expectNoDetails(page, 'card open')

    // Non-vacuity for the jump: from the top of the page the card is below the fold.
    await page.evaluate(() => window.scrollTo(0, 0))
    await expect(heading, 'from the top the heading is below the fold').not.toBeInViewport()

    // The button adds rows; the card it did not bring stays.
    await setExpanded(page, true)
    await expect(items(page)).toHaveCount(t.items.length)
    await expect(card).toHaveCount(1)
    await expectNoDetails(page, 'card open, expanded')

    // The link is still a jump — and never a toggle: a second press scrolls back to the
    // card, closes nothing and collapses nothing.
    await page.evaluate(() => window.scrollTo(0, 0))
    await expect(heading).not.toBeInViewport()
    await link.click()
    await expect(heading).toBeInViewport()
    await expect.poll(onTop, { message: 'the heading is on top after the second jump' }).toBe(true)
    await expect(card).toHaveCount(1)
    await expect(expandBtn(page), 'the link never collapses').toHaveAttribute('aria-expanded', 'true')
    await expect(items(page)).toHaveCount(t.items.length)

    // …and collapsing the list leaves the card open.
    await setExpanded(page, false)
    await expect(items(page)).toHaveCount(t.top)
    await expect(card, 'the button never closes the card').toHaveCount(1)

    // The card LEADS with the one sentence saying what the percentage is (22 §UC-TC-002
    // item 2a — it left the list for the card), before the first step.
    const meaning = card.getByTestId('top-meaning')
    await expect(meaning).toHaveText(MEANING)
    expect(await card.evaluate((el) => {
      const pos = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
      const h = el.querySelector('h2'), m = el.querySelector('[data-testid="top-meaning"]'), step = el.querySelector('.p2-step')
      return pos(h, m) && pos(m, step)
    }), 'heading → meaning → the first step').toBe(true)
    await expect(page.getByTestId('top-meaning'), 'the sentence exists once, in the card').toHaveCount(1)

    for (const line of [
      'Ako sa to počíta',
      'Berú sa len objednávky, v ktorých bola káva v ponuke.',
      'Káva, ktorá bola v ponuke iba pár mesiacov, tak nie je v nevýhode oproti stálici.',
      'Podiel = predané z tejto kávy ÷ všetko predané v rovnakom type.',
      'Sčítava sa to za všetky tieto objednávky naraz, takže väčšia objednávka zaváži viac.',
      'Príklad s vymyslenými číslami',
      // PO 2026-11-14: the example says the 10 kg is a SUM over several orders, at least two.
      'Káva bola v ponuke v 3 objednávkach. Vo všetkých troch sa spolu predalo 10 kg espressa, z toho 2,5 kg pripadlo na túto kávu.',
      '2,5 kg ÷ 10 kg = 25 %',
      'Sčítavajú sa vždy všetky objednávky, v ktorých bola káva v ponuke – najmenej dve.',
      'Do rebríčka ide káva, ktorá bola v ponuke aspoň v 2 objednávkach.',
      'Jedna vydarená objednávka na umiestnenie nestačí.',
      'Dobré vedieť',
    ]) await expect(card, line).toContainText(line, { useInnerText: false })
    // The Caramelo merge is said HERE (first line) — the list carries no note any more.
    await expect(card.getByRole('listitem')).toHaveText([
      'Všetky praženia Brazil Caramelo sa počítajú ako jedna káva.',
      'Kapsule sa počítajú na balenia, ostatné kávy na kilogramy.',
      'Typ kávy, ktorý pribudol neskôr, sa počíta len z objednávok, v ktorých bol v ponuke.',
      'Rebríček sa prepočíta po každej uzavretej objednávke.',
    ])
  })
})

test.describe('§3e guards: 320 px, vocabulary, D11', () => {
  test.afterAll(async () => { await UI.ctx?.dispose(); UI.ctx = null; UI.friend = null })

  /** Document + every ancestor of the tab strip: nothing wider than its box. Then every
   *  element of the view OUTSIDE the strip ends inside the viewport. */
  async function expectNoOverflow(page, where) {
    const m = await page.evaluate(() => {
      const client = document.documentElement.clientWidth
      const strip = document.querySelector('[data-testid="top-tabs"]')
      const chain = []
      for (let el = strip?.parentElement; el; el = el.parentElement) {
        if (el.scrollWidth > el.clientWidth + 1) chain.push(`${el.tagName.toLowerCase()}.${el.className} ${el.scrollWidth} > ${el.clientWidth}`)
      }
      const view = document.querySelector('[data-testid="portal-top-coffees"]')
      const spill = []
      for (const el of view.querySelectorAll('*')) {
        if (strip && strip.contains(el)) continue
        const r = el.getBoundingClientRect()
        if (r.width && r.right > client + 0.5) spill.push(`${el.tagName.toLowerCase()}.${el.className} right ${Math.round(r.right)}`)
      }
      return {
        client, doc: document.documentElement.scrollWidth, body: document.body.scrollWidth,
        chain, spill, hasStrip: !!strip,
        stripScroll: strip ? strip.scrollWidth : 0, stripClient: strip ? strip.clientWidth : 0,
      }
    })
    expect(m.client, `${where}: really 320 px`).toBe(320)
    expect(m.doc, `${where}: document`).toBeLessThanOrEqual(m.client)
    expect(m.body, `${where}: body`).toBeLessThanOrEqual(m.client)
    expect(m.chain, `${where}: the strip's ancestors`).toEqual([])
    expect(m.spill, `${where}: the view's own elements`).toEqual([])
    return m
  }

  test.describe('320 px', () => {
    test.use({ viewport: { width: 320, height: 800 } })

    // ~~every row expanded~~ → ~~compact and expanded DETAIL rows~~ — the row is ONE shape
    // (TC-T7), so what is measured is the short list, the long list, and the page with the
    // explanation card opened under it.
    test('320 px, live data, COMPACT, EXPANDED and with the card open: no horizontal overflow outside the (scrolling) tab strip', async ({ page }) => {
      await signInTop(page)
      const body = await openTop(page)
      const withList = tabbed(body).filter((t) => t.items.length)
      expect(withList.length, 'a type with a ranking').toBeGreaterThan(0)
      for (const t of withList) {
        await selectTab(page, t.label)
        await expect(items(page)).toHaveCount(compactOf(t).length)
        await expect(page.getByTestId('top-offered')).toHaveCount(compactOf(t).length)
        const m = await expectNoOverflow(page, `${t.key} compact`)
        expect(m.hasStrip).toBe(true)
        test.info().annotations.push({ type: `${t.key} strip`, description: `${m.stripScroll} / ${m.stripClient}` })
      }
      const more = expandable(body)
      expect(more, 'a type with more eligible coffees than `top`').toBeTruthy()
      await selectTab(page, more.label)
      await setExpanded(page, true)
      for (const t of withList) {
        await selectTab(page, t.label)
        await expect(items(page)).toHaveCount(t.items.length)
        await expect(page.getByTestId('top-offered')).toHaveCount(t.items.length)
        await expectNoOverflow(page, `${t.key} expanded`)
      }
      await page.getByTestId('top-how-link').click()
      await expect(page.getByTestId('top-how')).toBeVisible()
      await expectNoOverflow(page, 'card open')
    })

    test('320 px with hostile names (an 80-char unbroken one) and a 100,0 % share: still no overflow, compact or expanded', async ({ page }) => {
      await signInTop(page)
      const long = `Colombia-La-Moneda-Geisha-${'X'.repeat(54)}`
      const long6 = `Sixth-${'Y'.repeat(70)}`
      await mockTop(page, {
        orders_count: 10,
        types: [
          // SIX entries under a Top 5, so the button exists and the sixth row is hostile too.
          mockType('espresso', 'Espresso', 5, 10, [
            entry(1, long, 100, 10, { note: 'Všetky praženia spolu' }),
            entry(2, 'Colombia El Capitolio Strawberry Cocktail Extra Long Name Washed Natural', 35.4, 10, { tied: true }),
            entry(2, 'Brazil Rodomunho Natural', 35.4, 10, { tied: true }),
            entry(4, 'Mock Delta', 20, 10), entry(5, 'Mock Epsilon', 10, 10),
            entry(6, long6, 100, 10),
          ]),
          mockType('filter', 'Filter', 5, 10, []),
          mockType('filter_special', 'Filter Special', 5, 10, []),
          mockType('capsules', 'Kapsule', 3, 10, []),
        ],
      })
      await page.goto('/top-kav')
      await expect(items(page)).toHaveCount(5)
      await expect(items(page).first().getByTestId('top-name')).toHaveText(long)
      await expect(items(page).first().getByTestId('top-offered')).toHaveText('v ponuke 10 z 10')
      await expectNoOverflow(page, 'hostile compact')
      await setExpanded(page, true)
      await expect(items(page)).toHaveCount(6)
      await expect(items(page).first().getByTestId('top-name')).toHaveText(long)
      await expect(items(page).nth(5).getByTestId('top-name')).toHaveText(long6)
      await expect(items(page).nth(5).getByTestId('top-share')).toHaveText('100,0 %')
      await expectNoOverflow(page, 'hostile expanded')
    })
  })

  test.describe('desktop sweeps', () => {
    test.use({ viewport: DESKTOP })

    test('vocabulary: the app\'s own copy on /top-kav — compact, expanded AND with the card open — says neither „kolo/cyklus" nor /uzamk/i (with a non-vacuity gate each)', async ({ page }) => {
      await signInTop(page)
      const body = await openTop(page)
      const t = expandable(body)
      expect(t, 'a type with more eligible coffees than `top`').toBeTruthy()
      await selectTab(page, t.label)
      const sweep = async (state, mustSay) => {
        let copy = ''
        await expect.poll(async () => {
          copy = await page.evaluate(collectAppCopy())
          const hay = copy.toLowerCase()
          return mustSay.filter((p) => !hay.includes(p.toLowerCase()))
        }, { message: `${state}: the sweep really read /top-kav` }).toEqual([])
        const lines = copy.split('\n').map((l) => l.trim())
        expect(lines.filter((l) => BANNED.test(l)), `${state}: no „kolo/cyklus"`).toEqual([])
        expect(lines.filter((l) => /uzamk/i.test(l)), `${state}: no „uzamk…"`).toEqual([])
      }
      await sweep('compact', ['Top 5 káv', 'Ako sa to počíta?', `Top ${t.top} · ${expectedOrders(t.orders_count)}`, expectedShort(t.items[0], t), EXPAND_LABEL])
      await setExpanded(page, true)
      await sweep('expanded', ['Top 5 káv', `Celý rebríček · ${expectedOrders(t.orders_count)}`, expectedShort(t.items[t.items.length - 1], t), COLLAPSE_LABEL])
      await page.getByTestId('top-how-link').click()
      await expect(page.getByTestId('top-how')).toBeVisible()
      await sweep('card open', ['Dobré vedieť', 'Percento ukazuje', 'Príklad s vymyslenými číslami', 'Rebríček sa prepočíta po každej uzavretej objednávke.'])
    })

    test('vocabulary: coffee NAMES are data — a name saying „kola" renders, is `data-user-copy`, and the app sweep does not read it (the rows the button adds included)', async ({ page }) => {
      await signInTop(page)
      const poisoned = 'Káva z kola Uzamknutá'
      const poisoned6 = 'Šiesta káva z cyklu'
      await mockTop(page, {
        orders_count: 7,
        types: [
          // The sixth entry exists only expanded — and its „v ponuke 6 z 7" is on no other row.
          mockType('espresso', 'Espresso', 5, 7, [
            entry(1, poisoned, 60, 3), entry(2, 'Mock Beta', 40, 2), entry(3, 'Mock Gama', 30, 2),
            entry(4, 'Mock Delta', 20, 2), entry(5, 'Mock Epsilon', 10, 2), entry(6, poisoned6, 5, 6),
          ]),
          mockType('filter', 'Filter', 5, 0, []), mockType('filter_special', 'Filter Special', 5, 0, []),
          mockType('capsules', 'Kapsule', 3, 0, []),
        ],
      })
      await page.goto('/top-kav')
      await expect(items(page)).toHaveCount(5)
      for (const p of [poisoned, poisoned6]) expect(BANNED.test(p), `„${p}" is a real offender`).toBe(true)
      const check = async (state, needles, proof) => {
        const all = (await page.evaluate(collectAllCopy())).toLowerCase()
        const marked = (await page.evaluate(collectMarkedData())).map((x) => x.toLowerCase())
        const app = (await page.evaluate(collectAppCopy())).toLowerCase()
        for (const n of needles.map((x) => x.toLowerCase())) {
          expect(all, `${state}: it rendered`).toContain(n)
          expect(marked, `${state}: it is marked`).toContain(n)
          expect(app, `${state}: the app sweep does not see it`).not.toContain(n)
        }
        expect(app, `${state}: non-vacuity — the sweep read the list`).toContain(proof)
        return all
      }
      const compact = await check('compact', [poisoned], 'v ponuke 3 z 7')
      expect(compact, 'compact: the sixth entry is not on the page').not.toContain(poisoned6.toLowerCase())
      await setExpanded(page, true)
      await expect(items(page)).toHaveCount(6)
      await check('expanded', [poisoned, poisoned6], 'v ponuke 6 z 7')
    })

    test('D11: the ranking list — compact AND expanded — shows no kilograms, packs or money, only shares and order counts', async ({ page }) => {
      await signInTop(page)
      const body = await openTop(page)
      const AMOUNT = /\bkg\b|kilogram|\bks\b|balen|€|\bEUR\b/i
      // The list's APP copy (names are data and dropped — a coffee may be called anything).
      const listCopy = () => page.getByTestId('top-list').evaluate((el) => {
        const clone = el.cloneNode(true)
        for (const d of clone.querySelectorAll('[data-user-copy]')) d.remove()
        return clone.textContent
      })
      const walk = async (state, count) => {
        let walked = 0
        let rows = 0
        for (const t of tabbed(body)) {
          await selectTab(page, t.label)
          if (!t.items.length) continue
          await expect(items(page)).toHaveCount(count(t))
          const text = await listCopy()
          walked += 1
          rows += count(t)
          expect(text, `${t.key} ${state}: non-vacuity — the list's copy was read`).toContain('v ponuke ')
          expect(text).toContain('%')
          expect(text.match(AMOUNT), `${t.key} ${state}: no amount in the list`).toBeNull()
        }
        expect(walked, state).toBeGreaterThan(0)
        return rows
      }
      const compactRows = await walk('compact', (t) => compactOf(t).length)
      await selectTab(page, expandable(body).label)
      await setExpanded(page, true)
      const allRows = await walk('expanded', (t) => t.items.length)
      expect(allRows, 'non-vacuity: the expanded walk read MORE rows').toBeGreaterThan(compactRows)
      // Positive control: the same pattern DOES fire on the page — the invented-numbers
      // example in „Ako sa to počíta" legitimately says „10 kg", outside the list (the
      // card is on the page only once the link opened it).
      await expect(page.locator('#vypocet')).toHaveCount(0)
      await page.getByTestId('top-how-link').click()
      expect(await page.locator('#vypocet').textContent()).toMatch(AMOUNT)
    })
  })
})
