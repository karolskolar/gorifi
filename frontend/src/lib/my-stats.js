// Module 23 — „Moja káva v číslach": the pure DISPLAY arithmetic of a friend's own
// statistics (docs/specification/23-my-stats.md §Display rules).
//
// The numbers themselves come from the server (`GET /api/my-stats/:friendId`, computed
// by `backend/src/helpers/my-stats.js`). This file only turns them into what the three
// tabs print: the 250 g pack count, the cup estimate and the bar chart's short labels.
// Dependency-free on purpose — `my-stats.spec.js` §1 imports it with plain `node`,
// which is this repo's substitute for a unit test.

/** The standard pack every weight is converted to (PO 2026-11-14). */
export const PACK_GRAMS = 250

/**
 * Grams of coffee behind one cup in the estimate, for a friend who has not chosen a
 * dose of their own (`friends.cup_grams` NULL). The ONE home of the default — the
 * server stores no default, so changing this line changes it for everybody who never
 * touched the setting and for nobody who did.
 */
export const DEFAULT_CUP_GRAMS = 18

/**
 * The bounds of „Káva na jednu šálku" in the profile (23 §UC-MS-006). Mirrors of
 * `backend/src/helpers/my-stats.js CUP_GRAMS_MIN / CUP_GRAMS_MAX`, pinned EQUAL by
 * `my-stats.spec.js` §1 — the server is the rule, these only drive the stepper.
 */
export const MIN_CUP_GRAMS = 5
export const MAX_CUP_GRAMS = 30

/**
 * The dose the estimate divides by: the friend's own `cup_grams` when it is a whole
 * number inside the bounds, else the default. `null` (never chosen), `undefined` (the
 * profile has not hydrated yet) and anything malformed all read as the default, so the
 * card can never divide by zero or by a string.
 */
export function cupGramsOf(value) {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= MIN_CUP_GRAMS && value <= MAX_CUP_GRAMS
    ? value
    : DEFAULT_CUP_GRAMS
}

/**
 * „Ušetrené oproti e-shopu" (23 §UC-MS-007, PO 2026-11-15): Goriffee coffee costs this
 * many per cent LESS here than in the roastery's e-shop — the discount is taken off the
 * E-SHOP price. The ONE home of the number — the server publishes only the base
 * (`goriffee_total`, what the friend paid for Goriffee coffee; Robo is not in it).
 */
export const ESHOP_DISCOUNT_PCT = 30

/**
 * What the friend saved against the e-shop: the e-shop price minus what they paid. The
 * friend paid `100 − ESHOP_DISCOUNT_PCT` per cent of the e-shop price, so the saving is
 * paid × PCT / (100 − PCT) — 42.86 EUR on every 100 EUR paid, NOT 30. Computed in whole
 * cents, so „223.27 × 30 / 70" never meets a float before the one rounding. Anything
 * that is not a positive number saves nothing.
 */
export function eshopSaving(goriffeeTotal) {
  const n = Number(goriffeeTotal)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(Math.round(n * 100) * ESHOP_DISCOUNT_PCT / (100 - ESHOP_DISCOUNT_PCT)) / 100
}

/**
 * Grams → 250 g packs. `exact` is false when the division left a remainder (a 200 g or
 * a 150 g pack), which is what puts the „≈" in front of the count.
 *
 * @returns {{ count: number, exact: boolean }}
 */
export function packsOf(grams) {
  const g = Number(grams)
  if (!Number.isFinite(g) || g <= 0) return { count: 0, exact: true }
  const packs = g / PACK_GRAMS
  const count = Math.round(packs)
  return { count, exact: Math.abs(packs - count) < 0.001 }
}

/** „48" or „≈ 48" — the bare count, for a tile that names the unit below it. */
export function packsCount(grams) {
  const { count, exact } = packsOf(grams)
  return exact ? String(count) : `≈ ${count}`
}

/** „48 × 250 g" or „≈ 48 × 250 g" — the count with its unit, for a running line. */
export function packsLabel(grams) {
  return `${packsCount(grams)} × ${PACK_GRAMS} g`
}

/**
 * The cup estimate, rounded to tens — it is an estimate, and „664" would claim a
 * precision that a dose per cup does not have. Under ten cups it rounds to a whole cup.
 * `cupGrams` is the friend's own dose (`friends.cup_grams`); it goes through
 * `cupGramsOf()`, so an absent or malformed one is the default.
 */
export function cupsEstimate(grams, cupGrams) {
  const g = Number(grams)
  if (!Number.isFinite(g) || g <= 0) return 0
  const cups = g / cupGramsOf(cupGrams)
  return cups < 10 ? Math.round(cups) : Math.round(cups / 10) * 10
}

// Slovak month STEMS, so every case form matches („August", „augusta", „auguste").
// Order matters only where one stem is a prefix of another: „jún" / „júl" are distinct
// and „máj" is its own word, so the list is simply the calendar.
const MONTHS = [
  ['január', 'Jan'], ['február', 'Feb'], ['marec', 'Mar'], ['marc', 'Mar'],
  ['apríl', 'Apr'], ['máj', 'Máj'], ['jún', 'Jún'], ['júl', 'Júl'],
  ['august', 'Aug'], ['septemb', 'Sep'], ['októb', 'Okt'], ['novemb', 'Nov'],
  ['decemb', 'Dec'],
]

/** `[year, month, day]` off the front of an ISO date, or null. No `Date`: no timezone. */
function isoParts(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(typeof date === 'string' ? date : '')
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/**
 * The label under one bar. An order is named after its month („Goriffee August 2026"),
 * so the month is read from the NAME; one that names no month falls back to the short
 * date of the day it was opened („24. 4.").
 */
export function roundShortLabel(name, date) {
  const words = String(name ?? '').toLowerCase().split(/[^\p{L}]+/u)
  for (const word of words) {
    const hit = MONTHS.find(([stem]) => word.startsWith(stem))
    if (hit) return hit[1]
  }
  const parts = isoParts(date)
  return parts ? `${parts[2]}. ${parts[1]}.` : ''
}

/**
 * The year a bar belongs to: a four-digit year in the NAME wins („Goriffee Jún 2026"),
 * else the year of the date („Goriffee Máj 26", opened in April 2026). 0 when neither.
 */
export function roundYear(name, date) {
  const m = /(?<!\d)(20\d{2})(?!\d)/.exec(String(name ?? ''))
  if (m) return Number(m[1])
  const parts = isoParts(date)
  return parts ? parts[0] : 0
}

/** A share as the app prints it: one decimal, Slovak comma („66,5 %"). */
export function fmtShare(share) {
  const n = Number(share)
  return `${(Number.isFinite(n) ? n : 0).toFixed(1).replace('.', ',')} %`
}

/**
 * The three views behind „Moje objednávky". `query` is the `?tab=` value on
 * `/moje-objednavky`; the first tab has none, so the drawer's link lands on it and
 * every address a friend already knows keeps meaning what it meant.
 */
export const STATS_TABS = [
  { key: 'orders', label: 'Objednávky', query: null },
  { key: 'coffees', label: 'Moje kávy', query: 'kavy' },
  { key: 'time', label: 'V čase', query: 'v-case' },
]

/** `?tab=` → tab key. Anything unknown (or a repeated parameter) is the first tab. */
export function tabFromQuery(value) {
  const hit = STATS_TABS.find((t) => t.query !== null && t.query === value)
  return hit ? hit.key : STATS_TABS[0].key
}

/** Tab key → `?tab=` value, `null` for the first tab (no parameter at all). */
export function queryOfTab(key) {
  const hit = STATS_TABS.find((t) => t.key === key)
  return hit ? hit.query : null
}
