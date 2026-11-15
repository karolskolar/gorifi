<script setup>
// Module 23 — „Moja káva v číslach" (docs/specification/23-my-stats.md §UC-MS-002..005).
//
// The WHOLE „Moje objednávky" view: one heading, one tab bar, three tabs.
//
//   Objednávky   the friend's totals card, then the order history — which is NOT
//                rendered here: it arrives through the default SLOT, because every
//                piece of its state (the expanded row, the lazy lines, the per-row
//                pending/error) is module 18's and lives in `FriendPortalSession.vue`.
//   Moje kávy    what the friend orders most, by type and by roastery, and how many
//                of the circle's favourites they have tasted.
//   V čase       one bar per order, the longest run, the biggest order, a cup estimate.
//
// ⚠ NO NEW MENU ROW AND NO NEW ROUTE (PO 2026-11-14). The tab is a `?tab=` parameter
// on `/moje-objednavky`, owned by the session: this component is told which tab is
// open (`tab`) and says which one was asked for (`select`). It routes nothing.
//
// ⚠ ONE fetch, on mount, `loadSeq`-guarded. The view is `v-if`-mounted, so opening it
// again re-reads the figures.
//
// ⚠ A friend with no counted order gets NO card on the first tab — the history below
// it already says „Zatiaľ žiadne objednávky." and a card of zeros would say it twice.
// A failed read is the same: a slim banner with a retry, and the history still works.
//
// ⚠ These are the friend's OWN kilograms and money. Module 22's D11 („no kg, packs or
// money on the Top 5 screen") is about the CIRCLE's figures and still holds here: the
// „Ochutnané" card prints a share and a rank, nothing else, about anyone but the reader.
//
// Coffee, roastery and order names are catalogue/admin text → `data-user-copy`.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import api from '@/api'
import { fmtEur } from '@/lib/money'
import { kgLabel } from '@/lib/kg'
import { fmtDate } from '@/lib/dates'
import { coffeesLabel, distinctCoffeesWord, ordersLabel, ordersLocativeLabel } from '@/lib/plural'
import {
  ESHOP_DISCOUNT_PCT, STATS_TABS, cupGramsOf, cupsEstimate, eshopSaving, fmtShare, packsCount, packsLabel,
  roundShortLabel, roundYear,
} from '@/lib/my-stats'

const props = defineProps({
  friendId: { type: [String, Number], required: true },
  /** Which tab is open — a `STATS_TABS` key. The session owns it (the `?tab=` query). */
  tab: { type: String, default: 'orders' },
  /**
   * The friend's own dose per cup (`friends.cup_grams`, 23 §UC-MS-006) — `null` when
   * never chosen, `undefined` until the session's profile hydrates. Read through
   * `cupGramsOf()`, so both are the default. A PROP, not part of the statistics
   * payload: the profile is its one writer, and a save there re-computes the card
   * without a second request.
   */
  cupGrams: { type: Number, default: undefined },
})
// `edit-cup-grams`: the card's „Zmeniť gramáž" — the session opens the profile modal,
// which is the setting's only home.
const emit = defineEmits(['select', 'edit-cup-grams'])

/** How many coffees „Najčastejšie objednávané" lists. */
const TOP_COFFEES = 5
/** The tallest bar, in px — the plot is 172px and the value label needs the rest. */
const BAR_MAX_PX = 136

const EMPTY_TEXT = 'Štatistiky sa zobrazia po prvej uzavretej objednávke kávy.'

const stats = ref(null)
const loading = ref(true)
const error = ref(false)

let loadSeq = 0
async function load() {
  const seq = ++loadSeq
  loading.value = true
  error.value = false
  try {
    const res = await api.getMyStats(props.friendId)
    if (seq !== loadSeq) return
    stats.value = res
  } catch {
    if (seq !== loadSeq) return
    error.value = true
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}
onMounted(load)
onBeforeUnmount(() => { loadSeq += 1 })

const hasStats = computed(() => !!stats.value && stats.value.orders_count > 0)

// ── The tab bar ────────────────────────────────────────────────────────────────
const activeTab = computed(() => (STATS_TABS.some((t) => t.key === props.tab) ? props.tab : STATS_TABS[0].key))
const tabId = (key) => `ms-tab-${key}`
const PANEL_ID = 'ms-panel'

function selectTab(key) {
  if (key !== activeTab.value) emit('select', key)
}

// Arrow / Home / End move AND select, the same as the Top 5 type tabs.
function onTabKey(event, index) {
  const last = STATS_TABS.length - 1
  let next = null
  if (event.key === 'ArrowRight') next = index === last ? 0 : index + 1
  else if (event.key === 'ArrowLeft') next = index === 0 ? last : index - 1
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = last
  if (next === null) return
  event.preventDefault()
  selectTab(STATS_TABS[next].key)
  event.currentTarget.parentElement.querySelectorAll('[role="tab"]')[next]?.focus()
}

// „11.95 kg" → „11.95": the hero prints the unit in its own, smaller face. Sliced off
// `kgLabel()` so the rounding keeps its one home.
const kgNumber = (grams) => kgLabel(grams).replace(/ kg$/, '')
// „223.27 EUR" → „223.27", for the same reason: `fmtEur()` keeps the format's one home.
const eurNumber = (value) => fmtEur(value).replace(/ EUR$/, '')

// ── Tab 1: the totals card ─────────────────────────────────────────────────────
// „Ušetrené oproti e-shopu" (23 §UC-MS-007): the server publishes what was paid for
// Goriffee coffee, `eshopSaving()` owns the discount and its formula. Robo is not in the base.
const saving = computed(() => eshopSaving(stats.value?.goriffee_total))

const ordersSub = computed(() => {
  const s = stats.value
  return s.orders_count >= s.rounds_count ? 'ani jedna vynechaná' : 'od prvej objednávky'
})

const packetaNote = computed(() => {
  const p = stats.value?.packeta
  if (!p || !p.count) return ''
  if (p.fee != null && p.count > 1) {
    return `Packeta: ${p.count} × ${fmtEur(p.fee)} = ${fmtEur(p.fee_total)} navyše, do súm vyššie sa neráta.`
  }
  return `Packeta: ${fmtEur(p.fee_total)} navyše (${ordersLocativeLabel(p.count)}), do súm vyššie sa neráta.`
})

// ── Tab 2: Moje kávy ───────────────────────────────────────────────────────────
const topCoffees = computed(() => {
  const items = stats.value?.coffees?.items || []
  const max = items.length ? items[0].grams : 0
  return items.slice(0, TOP_COFFEES).map((c, i) => ({
    ...c,
    rank: i + 1,
    width: max > 0 ? `${Math.max(4, Math.round((c.grams / max) * 100))}%` : '0%',
  }))
})

// The list is cut at five; a coffee just under the cut with the SAME weight as the
// fifth is no worse than it, and the note says so instead of pretending otherwise.
const coffeeNote = computed(() => {
  const items = stats.value?.coffees?.items || []
  if (!items.length) return ''
  if (items.length < TOP_COFFEES) return 'Zatiaľ je to celý zoznam – rebríček sa naplní časom.'
  const edge = items[TOP_COFFEES - 1].grams
  const tied = items.slice(TOP_COFFEES).filter((c) => c.grams === edge).length
  if (!tied) return ''
  return `Mimo zoznamu: ešte ${coffeesLabel(tied)} s rovnakým množstvom (${kgLabel(edge)}), poradie na konci je preto tesné.`
})

const typeRows = computed(() => (stats.value?.types || []).map((t) => ({
  ...t,
  width: `${Math.max(0, Math.min(100, Number(t.share) || 0))}%`,
})))

const roasteries = computed(() => stats.value?.roasteries || [])

// The circle's favourites: one type at a time, the friend picks which.
const circleKey = ref(null)
const circleTypes = computed(() => stats.value?.circle || [])
const circleType = computed(() => circleTypes.value.find((t) => t.key === circleKey.value) || circleTypes.value[0] || null)
function selectCircle(key) { circleKey.value = key }

// ── Tab 3: V čase ──────────────────────────────────────────────────────────────
const series = computed(() => {
  const rounds = stats.value?.rounds || []
  const first = rounds.findIndex((r) => r.ordered)
  return rounds.map((r, i) => ({
    ...r,
    year: roundYear(r.name, r.date),
    short: roundShortLabel(r.name, r.date),
    beforeFirst: first === -1 || i < first,
  }))
})

const years = computed(() => [...new Set(series.value.map((r) => r.year))].sort((a, b) => a - b))
const yearSel = ref(null)
const year = computed(() => (years.value.includes(yearSel.value) ? yearSel.value : years.value[years.value.length - 1] ?? null))

const bars = computed(() => {
  const list = series.value.filter((r) => r.year === year.value)
  const max = list.reduce((m, r) => Math.max(m, r.ordered ? r.grams : 0), 0)
  return list.map((r) => ({
    ...r,
    height: r.ordered && max > 0 ? `${Math.max(4, Math.round((r.grams / max) * BAR_MAX_PX))}px` : null,
    aria: `${r.short} ${r.year}: ${r.ordered ? kgLabel(r.grams) : 'bez objednávky'}`,
  }))
})

// The selected bar: the friend's pick while it is on the screen, else the newest
// ORDERED one of that year (a year with no order at all selects its newest bar).
const barSel = ref(null)
const selectedBar = computed(() => {
  const list = bars.value
  return list.find((b) => b.cycle_id === barSel.value)
    || [...list].reverse().find((b) => b.ordered)
    || list[list.length - 1]
    || null
})
function selectBar(id) { barSel.value = id }
function selectYear(y) {
  yearSel.value = y
  barSel.value = null
}

const missingText = computed(() => {
  const b = selectedBar.value
  if (!b || b.ordered) return ''
  const since = stats.value?.since
  return b.beforeFirst && since
    ? `Bez objednávky – prvá objednávka je až z ${fmtDate(since)}.`
    : 'Bez objednávky.'
})

const streak = computed(() => {
  const s = stats.value?.streak || { current: 0, longest: 0 }
  // „8 objednávok" → „objednávok": the number is printed on its own line.
  const word = ordersLabel(s.longest).replace(/^\d+\s/, '')
  const running = s.longest > 0 && s.current === s.longest
  return { n: s.longest, text: `${word} za sebou${running ? ', stále trvá' : ''}` }
})
</script>

<template>
  <div class="ms" data-testid="portal-my-stats">
    <!-- 28px on a phone / 34px on desktop — module 18's heading rule for this view
         (§UC-PI-009); the accent word names the open tab. -->
    <h2 class="h-screen text-[28px] sm:text-[34px]" data-testid="stats-heading">
      <template v-if="activeTab === 'coffees'">Moje <span class="hl">kávy</span></template>
      <template v-else-if="activeTab === 'time'">Káva <span class="hl">v čase</span></template>
      <template v-else>Moje <span class="hl">objednávky</span></template>
    </h2>

    <!-- THE THREE TABS. In the page column, never fixed or sticky. -->
    <div class="ms-tabs" role="tablist" aria-label="Moje objednávky" data-testid="stats-tabs">
      <button
        v-for="(t, i) in STATS_TABS"
        :id="tabId(t.key)"
        :key="t.key"
        type="button"
        role="tab"
        class="ms-tab"
        :class="{ on: t.key === activeTab }"
        :aria-selected="t.key === activeTab ? 'true' : 'false'"
        :aria-controls="PANEL_ID"
        :tabindex="t.key === activeTab ? 0 : -1"
        :data-tab="t.key"
        @click="selectTab(t.key)"
        @keydown="onTabKey($event, i)"
      >{{ t.label }}</button>
    </div>

    <div
      :id="PANEL_ID"
      class="ms-panel"
      role="tabpanel"
      :aria-labelledby="tabId(activeTab)"
      data-testid="stats-panel"
      :data-tab="activeTab"
    >
      <!-- ══════════════════════ 1 · OBJEDNÁVKY ══════════════════════ -->
      <template v-if="activeTab === 'orders'">
        <div v-if="error" class="banner danger slim" role="alert" data-testid="stats-error">
          <span class="dot" aria-hidden="true"></span>
          <div class="ms-error-body">
            <div>Štatistiky sa nepodarilo načítať.</div>
            <button type="button" class="btn" :disabled="loading" data-testid="stats-retry" @click="load">Skúsiť znova</button>
          </div>
        </div>

        <template v-else-if="hasStats">
          <section class="ms-card hl ms-summary" data-testid="stats-summary">
            <div class="ms-card-head">
              <div class="ms-kicker">Moja káva v číslach</div>
              <div v-if="stats.since" class="ms-chip" data-testid="stats-since">od {{ fmtDate(stats.since) }}</div>
            </div>

            <div>
              <!-- Weight / money. The „/" belongs to the WEIGHT group, so when the sum
                   wraps under it on a narrow screen the slash ends the first line and
                   never starts the second. -->
              <div class="ms-hero-row">
                <div class="ms-hero-w">
                  <div class="ms-hero" data-testid="stats-kg">
                    <span class="ms-hero-n">{{ kgNumber(stats.grams) }}</span>
                    <span class="ms-hero-u">kg</span>
                  </div>
                  <span class="ms-hero-sep" aria-hidden="true">/</span>
                </div>
                <div class="ms-hero ms-hero-money" data-testid="stats-total">
                  <span class="ms-hero-mn">{{ eurNumber(stats.total) }}</span>
                  <span class="ms-hero-mu">EUR</span>
                </div>
              </div>
              <div class="ms-dim ms-hero-cap">kávy a suma za ňu spolu v uzavretých objednávkach</div>
            </div>

            <div class="ms-grid">
              <div class="ms-tile tint" data-testid="stats-saving">
                <div class="ms-tile-l">Ušetrené oproti <span class="ms-nb">e-shopu</span></div>
                <div class="ms-tile-v">{{ fmtEur(saving) }}</div>
                <div class="ms-tile-s">pri káve Goriffee</div>
              </div>
              <div class="ms-tile tint" data-testid="stats-orders">
                <div class="ms-tile-l">Objednávky</div>
                <div class="ms-tile-v">{{ stats.orders_count }} z {{ stats.rounds_count }}</div>
                <div class="ms-tile-s">{{ ordersSub }}</div>
              </div>
              <div class="ms-tile" data-testid="stats-packs">
                <div class="ms-tile-l">Balíčky kávy</div>
                <div class="ms-tile-v">{{ packsCount(stats.grams) }}</div>
                <div class="ms-tile-s">v prepočte na 250 g</div>
              </div>
              <div class="ms-tile" data-testid="stats-avg">
                <div class="ms-tile-l">Priemerná objednávka</div>
                <div class="ms-tile-v">{{ fmtEur(stats.avg_total) }}</div>
                <div class="ms-tile-s">{{ kgLabel(stats.avg_grams) }} na objednávku</div>
              </div>
            </div>

            <p class="ms-foot" data-testid="stats-footnote">Počítajú sa uzavreté objednávky kávy. Sumy sú za kávu, bez poplatku za Packetu. Úspora je rozdiel oproti cene v e-shope: káva Goriffee je tu o {{ ESHOP_DISCOUNT_PCT }} % lacnejšia – káva Robo sa do nej neráta. Balíčky sú kilá prepočítané na štandardné 250 g balenie – káva sa predáva aj po 150 g, 200 g a 1 kg.</p>
            <p v-if="packetaNote" class="ms-note" data-testid="stats-packeta">{{ packetaNote }}</p>
          </section>

          <h3 class="ms-section" data-testid="stats-history-label">História objednávok</h3>
        </template>

        <!-- Module 18's history list (§UC-PI-009) — the session's markup and state. -->
        <slot />
      </template>

      <!-- ══════════════ 2 + 3 · the states the two stats tabs share ══════════════ -->
      <template v-else>
        <p v-if="loading && !stats" class="sub ms-state" data-testid="stats-loading">Načítavam štatistiky…</p>

        <div v-else-if="error" class="banner danger" role="alert" data-testid="stats-error">
          <span class="dot" aria-hidden="true"></span>
          <div class="ms-error-body">
            <div>Štatistiky sa nepodarilo načítať.</div>
            <button type="button" class="btn" :disabled="loading" data-testid="stats-retry" @click="load">Skúsiť znova</button>
          </div>
        </div>

        <p v-else-if="!hasStats" class="sub ms-state" data-testid="stats-empty">{{ EMPTY_TEXT }}</p>

        <!-- ══════════════════════ 2 · MOJE KÁVY ══════════════════════ -->
        <template v-else-if="activeTab === 'coffees'">
          <div class="ms-head-row">
            <h3 class="ms-section">Najčastejšie objednávané</h3>
            <span class="ms-dim ms-small">podľa množstva</span>
          </div>

          <ol class="ms-list" data-testid="stats-coffees">
            <li
              v-for="c in topCoffees"
              :key="`${c.type_key}:${c.name}`"
              class="ms-card ms-coffee"
              :class="{ hl: c.rank === 1 }"
              data-testid="stats-coffee"
            >
              <div class="ms-coffee-top">
                <span class="ms-rank" :class="{ first: c.rank === 1 }">{{ c.rank }}</span>
                <span class="ms-coffee-name"><span data-user-copy>{{ c.name }}</span></span>
                <span class="ms-coffee-kg" data-testid="stats-coffee-kg">{{ kgLabel(c.grams) }}</span>
              </div>
              <div class="ms-track" aria-hidden="true"><div class="ms-fill" :style="{ width: c.width }"></div></div>
              <div class="ms-coffee-meta">
                <span class="ms-chip"><span data-user-copy>{{ c.type_label }}</span></span>
                <span class="ms-dim ms-small">{{ packsLabel(c.grams) }} · {{ ordersLocativeLabel(c.orders_count) }}</span>
              </div>
              <div v-if="c.note" class="ms-dim ms-small">{{ c.note }}</div>
            </li>
          </ol>
          <p v-if="coffeeNote" class="ms-dim ms-small" data-testid="stats-coffee-note">{{ coffeeNote }}</p>

          <div class="ms-grid">
            <div class="ms-tile" data-testid="stats-distinct">
              <div class="ms-big">{{ stats.coffees.distinct }}</div>
              <div class="ms-tile-s">{{ distinctCoffeesWord(stats.coffees.distinct) }}</div>
            </div>
            <div class="ms-tile" data-testid="stats-roastery">
              <div class="ms-tile-l">Pražiareň</div>
              <template v-if="roasteries.length === 1">
                <div class="ms-tile-v ms-wrap"><span data-user-copy>{{ roasteries[0].name }}</span></div>
                <div class="ms-tile-s">všetkých {{ kgLabel(roasteries[0].grams) }}</div>
              </template>
              <template v-else>
                <div v-for="r in roasteries" :key="r.name" class="ms-roastery">
                  <span class="ms-roastery-n"><span data-user-copy>{{ r.name }}</span></span>
                  <span class="ms-dim ms-small">{{ kgLabel(r.grams) }}</span>
                </div>
              </template>
            </div>
          </div>

          <section class="ms-card ms-pad" data-testid="stats-types">
            <div class="ms-kicker">Čo pijem</div>
            <div v-for="t in typeRows" :key="t.key" class="ms-type" data-testid="stats-type">
              <div class="ms-type-top">
                <span class="ms-type-l"><span data-user-copy>{{ t.label }}</span></span>
                <span class="ms-small"><b>{{ fmtShare(t.share) }}</b> <span class="ms-dim">· {{ kgLabel(t.grams) }}</span></span>
              </div>
              <div class="ms-track" aria-hidden="true"><div class="ms-fill" :style="{ width: t.width }"></div></div>
            </div>
          </section>

          <section v-if="circleType" class="ms-card hl ms-pad" data-testid="stats-circle">
            <div>
              <div class="ms-kicker">Z obľúbených káv ostatných</div>
              <div class="ms-tasted" data-testid="stats-tasted">Ochutnané {{ circleType.tasted_count }} z {{ circleType.items.length }}</div>
            </div>

            <div v-if="circleTypes.length > 1" class="ms-toggle" role="group" aria-label="Typ kávy">
              <button
                v-for="t in circleTypes"
                :key="t.key"
                type="button"
                class="ms-toggle-b"
                :class="{ on: t.key === circleType.key }"
                :aria-pressed="t.key === circleType.key ? 'true' : 'false'"
                :data-type="t.key"
                data-testid="stats-circle-type"
                @click="selectCircle(t.key)"
              >{{ t.label }}</button>
            </div>

            <ol class="ms-circle" data-testid="stats-circle-list">
              <li v-for="(it, i) in circleType.items" :key="`${circleType.key}:${i}`" class="ms-circle-row" data-testid="stats-circle-item">
                <span class="ms-circle-rank">{{ it.rank }}</span>
                <span class="ms-circle-text">
                  <span class="ms-circle-name"><span data-user-copy>{{ it.name }}</span></span>
                  <span class="ms-dim ms-small">podiel {{ fmtShare(it.share) }}</span>
                </span>
                <span v-if="it.tasted" class="ms-mark yes" data-testid="stats-circle-mark">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10" /></svg>
                  ochutnané
                </span>
                <span v-else class="ms-mark" data-testid="stats-circle-mark">ešte nie</span>
              </li>
            </ol>

            <router-link to="/top-kav" class="ms-link" data-testid="stats-top-link">
              <span>Celý rebríček Top 5 káv</span>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
            </router-link>
          </section>
        </template>

        <!-- ══════════════════════ 3 · V ČASE ══════════════════════ -->
        <template v-else>
          <section class="ms-card ms-pad" data-testid="stats-chart">
            <div class="ms-head-row">
              <div class="ms-kicker">Káva v každej objednávke</div>
              <span class="ms-dim ms-small">v kg, rok {{ year }}</span>
            </div>

            <div v-if="years.length > 1" class="ms-toggle" role="group" aria-label="Rok">
              <button
                v-for="y in years"
                :key="y"
                type="button"
                class="ms-toggle-b"
                :class="{ on: y === year }"
                :aria-pressed="y === year ? 'true' : 'false'"
                data-testid="stats-year"
                @click="selectYear(y)"
              >{{ y }}</button>
            </div>

            <!-- One series, so no legend: the card's title names it. Every bar is a
                 button; the picked one is the accent, and only it carries its value. -->
            <div class="ms-plot" :class="{ dense: bars.length > 9 }">
              <button
                v-for="b in bars"
                :key="b.cycle_id"
                type="button"
                class="ms-bar"
                :class="{ on: selectedBar && b.cycle_id === selectedBar.cycle_id, missing: !b.ordered }"
                :aria-pressed="selectedBar && b.cycle_id === selectedBar.cycle_id ? 'true' : 'false'"
                :aria-label="b.aria"
                data-testid="stats-bar"
                @click="selectBar(b.cycle_id)"
              >
                <span v-if="b.ordered && selectedBar && b.cycle_id === selectedBar.cycle_id" class="ms-bar-v">{{ kgNumber(b.grams) }}</span>
                <span v-if="b.ordered" class="ms-bar-fill" :style="{ height: b.height }"></span>
                <span v-else class="ms-bar-stub"></span>
              </button>
            </div>
            <div class="ms-axis" :class="{ dense: bars.length > 9 }" aria-hidden="true">
              <span
                v-for="b in bars"
                :key="b.cycle_id"
                :class="{ on: selectedBar && b.cycle_id === selectedBar.cycle_id }"
              >{{ b.short }}</span>
            </div>

            <div v-if="selectedBar" class="ms-detail" aria-live="polite" data-testid="stats-bar-detail">
              <div class="ms-detail-n"><span data-user-copy>{{ selectedBar.name }}</span></div>
              <div v-if="selectedBar.ordered">{{ kgLabel(selectedBar.grams) }} · {{ packsLabel(selectedBar.grams) }} · {{ fmtEur(selectedBar.total) }}</div>
              <div v-else>{{ missingText }}</div>
            </div>
            <p class="ms-dim ms-small">Ťuknutím na stĺpec sa zobrazí detail objednávky.</p>
          </section>

          <div class="ms-grid">
            <div class="ms-tile" data-testid="stats-streak">
              <div class="ms-tile-l">Séria bez prestávky</div>
              <div class="ms-big">{{ streak.n }}</div>
              <div class="ms-tile-s">{{ streak.text }}</div>
            </div>
            <div v-if="stats.biggest" class="ms-tile" data-testid="stats-biggest">
              <div class="ms-tile-l">Najväčšia objednávka</div>
              <div class="ms-tile-v ms-tile-v30">{{ fmtEur(stats.biggest.total) }}</div>
              <div class="ms-tile-s ms-wrap"><span data-user-copy>{{ stats.biggest.name }}</span> · {{ kgLabel(stats.biggest.grams) }}</div>
            </div>
          </div>

          <section class="ms-cups" data-testid="stats-cups">
            <svg class="ms-cups-ico" width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4 9h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V9z" />
              <path d="M16 11h2a2.5 2.5 0 0 1 0 5h-2" />
              <path d="M8 3v3M12 3v3" />
            </svg>
            <div class="ms-cups-text">
              <div class="ms-kicker">Odhad šálok</div>
              <div class="ms-cups-n" data-testid="stats-cups-n">≈ {{ cupsEstimate(stats.grams, cupGrams) }}</div>
              <div class="ms-cups-s">šálok z {{ kgLabel(stats.grams) }}, pri {{ cupGramsOf(cupGrams) }} g kávy na šálku</div>
              <button type="button" class="ms-cups-edit" data-testid="stats-cups-edit" @click="emit('edit-cup-grams')">Zmeniť gramáž</button>
            </div>
          </section>
        </template>
      </template>
    </div>
  </div>
</template>

<style scoped>
/* The view's own flex column — the page column is not one (18 §UC-PI-009). */
.ms { display: flex; flex-direction: column; gap: 12px; }
.ms-panel { display: flex; flex-direction: column; gap: 12px; }

/* ── the tab bar ── */
.ms-tabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 3px;
  background: var(--nb-ink, #0a0a0a);
  border: 3px solid var(--nb-ink, #0a0a0a);
  border-radius: 12px;
  box-shadow: 3px 3px 0 var(--nb-ink, #0a0a0a);
  overflow: hidden;
}
.ms-tab {
  min-height: 48px;
  padding: 6px 4px;
  border: 0;
  border-radius: 0;
  background: var(--surface, #fff);
  color: var(--nb-ink, #0a0a0a);
  font-family: var(--font-display);
  font-weight: 800;
  /* „Objednávky" is the longest label: it must fit a third of a 320 px screen on ONE line. */
  font-size: clamp(13px, 3.9vw, 18px);
  line-height: 1;
  text-transform: uppercase;
  white-space: nowrap;
  cursor: pointer;
}
.ms-tab.on { background: var(--accent, #ff2d87); color: var(--accent-ink, #fff8f3); }
.ms-tab:focus-visible { outline: 3px solid var(--nb-ink, #0a0a0a); outline-offset: -6px; }

/* ── shared pieces ── */
.ms-card {
  background: var(--surface, #fff);
  border: 3px solid var(--nb-ink, #0a0a0a);
  border-radius: 14px;
  box-shadow: 3px 3px 0 var(--nb-ink, #0a0a0a);
}
.ms-card.hl { box-shadow: 4px 4px 0 var(--accent, #ff2d87); }
.ms-pad { padding: 14px; display: flex; flex-direction: column; gap: 12px; }
.ms-summary { padding: 16px; display: flex; flex-direction: column; gap: 14px; }
.ms-card-head, .ms-head-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.ms-head-row { align-items: baseline; }
.ms-kicker { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.1em; line-height: 1.3; }
.ms-section { margin: 6px 0 0; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.1em; line-height: 1.3; }
.ms-chip {
  font-size: 11.5px; font-weight: 500; line-height: 1.3; text-transform: uppercase;
  border: 2px dashed var(--nb-ink, #0a0a0a); border-radius: 6px; padding: 2px 7px; white-space: nowrap;
}
.ms-dim { color: var(--ink-dim, rgba(10, 10, 10, 0.66)); }
.ms-small { font-size: 12.5px; line-height: 1.35; }
.ms-wrap { overflow-wrap: anywhere; }
.ms-state { text-align: center; padding: 24px 0; }
.ms-error-body { min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 10px; }

/* ── the totals card ── */
/* The number scales with the screen and the unit may drop below it: a three-digit
   weight („123.45 kg") is 303 px wide at 88 px, wider than a 320 px screen's card. */
.ms-hero { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; min-width: 0; }
/* Weight / money on one baseline; the sum is the smaller of the two figures. Sized so
   „25.15 kg / 940.63 EUR" stays on ONE line from 360 px up; longer figures wrap after
   the slash. */
.ms-hero-n { font-family: var(--font-display); font-weight: 900; font-size: clamp(40px, 14vw, 68px); line-height: 0.8; min-width: 0; overflow-wrap: anywhere; }
.ms-hero-u { font-family: var(--font-display); font-weight: 800; font-size: clamp(20px, 6.4vw, 30px); line-height: 1; }
.ms-hero-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; min-width: 0; }
.ms-hero-w { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; min-width: 0; }
.ms-hero-sep {
  font-family: var(--font-display); font-weight: 500; font-size: clamp(22px, 7.4vw, 36px); line-height: 1;
  opacity: 0.45;
}
.ms-hero-money { gap: 5px; }
.ms-hero-mn { font-family: var(--font-display); font-weight: 900; font-size: clamp(22px, 7.4vw, 36px); line-height: 1; min-width: 0; overflow-wrap: anywhere; }
.ms-hero-mu { font-family: var(--font-display); font-weight: 800; font-size: clamp(14px, 4.2vw, 20px); line-height: 1; }
.ms-hero-cap { margin-top: 10px; font-size: 14px; line-height: 1.35; }
.ms-nb { white-space: nowrap; }
.ms-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.ms-tile {
  min-width: 0;
  background: var(--surface, #fff);
  border: 2px solid var(--nb-ink, #0a0a0a);
  border-radius: 10px;
  padding: 10px 12px;
}
.ms-tile.tint { background: var(--accent-soft, #ffe3ef); }
.ms-tile-l { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; line-height: 1.3; }
.ms-tile-v { font-family: var(--font-display); font-weight: 800; font-size: clamp(18px, 5.4vw, 28px); line-height: 1.1; margin-top: 2px; }
.ms-tile-v30 { font-size: clamp(20px, 6vw, 30px); }
.ms-tile-s { font-size: 12.5px; line-height: 1.35; color: var(--ink-dim, rgba(10, 10, 10, 0.66)); margin-top: 2px; }
.ms-big { font-family: var(--font-display); font-weight: 900; font-size: 52px; line-height: 0.9; }
.ms-foot { margin: 0; font-size: 12.5px; line-height: 1.4; color: var(--ink-dim, rgba(10, 10, 10, 0.66)); }
.ms-note {
  margin: 0; font-size: 12.5px; line-height: 1.4;
  border: 2px dashed var(--nb-ink, #0a0a0a); border-radius: 8px; padding: 8px 10px;
}

/* ── Moje kávy ── */
.ms-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.ms-coffee { border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
.ms-coffee-top { display: flex; align-items: center; gap: 10px; }
.ms-rank {
  flex: 0 0 auto; width: 32px; height: 32px;
  display: flex; align-items: center; justify-content: center;
  border: 3px solid var(--nb-ink, #0a0a0a); border-radius: 8px;
  font-family: var(--font-display); font-weight: 900; font-size: 24px; line-height: 1; padding-bottom: 3px;
  background: var(--surface, #fff);
}
.ms-rank.first { background: var(--accent, #ff2d87); color: var(--accent-ink, #fff8f3); }
.ms-coffee-name { flex: 1; min-width: 0; font-weight: 700; font-size: 15px; line-height: 1.25; overflow-wrap: anywhere; }
.ms-coffee-kg { flex: 0 0 auto; font-family: var(--font-display); font-weight: 800; font-size: 25px; line-height: 1; white-space: nowrap; }
.ms-coffee-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; }
/* The type label is catalogue text (a product's purpose): one that is longer than the
   row breaks inside the chip instead of pushing the page sideways. */
.ms-coffee-meta .ms-chip { min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.ms-track {
  height: 12px; border: 2px solid var(--nb-ink, #0a0a0a); border-radius: 5px;
  background: var(--surface-2, #fff0f6); overflow: hidden;
}
.ms-fill { height: 100%; background: var(--accent, #ff2d87); border-right: 2px solid var(--nb-ink, #0a0a0a); }
.ms-roastery { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin-top: 4px; }
.ms-roastery-n { min-width: 0; font-family: var(--font-display); font-weight: 800; font-size: 22px; line-height: 1.1; overflow-wrap: anywhere; }
.ms-type { display: flex; flex-direction: column; gap: 5px; }
.ms-type-top { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.ms-type-l { min-width: 0; font-weight: 700; font-size: 15px; line-height: 1.25; overflow-wrap: anywhere; }

.ms-tasted { margin-top: 4px; font-family: var(--font-display); font-weight: 800; font-size: 30px; line-height: 1; }
.ms-toggle { display: flex; flex-wrap: wrap; gap: 8px; }
.ms-toggle-b {
  flex: 1 1 auto; min-height: 44px; padding: 4px 10px;
  border: 3px solid var(--nb-ink, #0a0a0a); border-radius: 10px;
  background: var(--surface, #fff); color: var(--nb-ink, #0a0a0a);
  font-size: 15px; font-weight: 700; line-height: 1.2; cursor: pointer;
}
.ms-toggle-b.on { background: var(--accent, #ff2d87); color: var(--accent-ink, #fff8f3); box-shadow: 3px 3px 0 var(--nb-ink, #0a0a0a); }
.ms-circle { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.ms-circle-row { display: flex; align-items: center; gap: 10px; padding: 9px 0; border-top: 2px solid var(--nb-ink, #0a0a0a); }
.ms-circle-row:first-child { border-top: 0; padding-top: 0; }
.ms-circle-rank { flex: 0 0 22px; font-family: var(--font-display); font-weight: 900; font-size: 22px; line-height: 1; text-align: center; }
.ms-circle-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.ms-circle-name { font-weight: 600; font-size: 15px; line-height: 1.25; overflow-wrap: anywhere; }
.ms-mark {
  flex: 0 0 auto; display: inline-flex; align-items: center; gap: 4px;
  font-size: 11.5px; font-weight: 600; line-height: 1.3; text-transform: uppercase; white-space: nowrap;
  border: 2px dashed var(--nb-ink, #0a0a0a); border-radius: 6px; padding: 2px 7px;
}
.ms-mark.yes { border-style: solid; background: var(--accent-soft, #ffe3ef); }
.ms-link {
  min-height: 44px; display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 8px 12px; border: 2px solid var(--nb-ink, #0a0a0a); border-radius: 10px;
  background: var(--accent-soft, #ffe3ef); color: var(--nb-ink, #0a0a0a);
  font-weight: 700; font-size: 15px; line-height: 1.2; text-decoration: none;
}

/* ── V čase ── */
.ms-plot {
  display: flex; align-items: flex-end; gap: 4px; height: 172px;
  border-bottom: 3px solid var(--nb-ink, #0a0a0a);
}
.ms-plot.dense { gap: 2px; }
.ms-bar {
  flex: 1 1 0; min-width: 0; height: 100%; padding: 0; border: 0; background: transparent;
  color: var(--nb-ink, #0a0a0a); cursor: pointer;
  display: flex; flex-direction: column; justify-content: flex-end; align-items: center; gap: 4px;
}
.ms-bar-v { font-size: 12.5px; font-weight: 800; line-height: 1; white-space: nowrap; }
.ms-bar-fill {
  width: min(28px, 100% - 4px);
  border: 2px solid var(--nb-ink, #0a0a0a); border-bottom: 0; border-radius: 4px 4px 0 0;
  background: var(--accent-soft, #ffe3ef);
}
.ms-bar.on .ms-bar-fill { background: var(--accent, #ff2d87); }
.ms-bar-stub {
  width: min(28px, 100% - 4px); height: 6px;
  border: 2px dashed var(--nb-ink, #0a0a0a); border-bottom: 0; border-radius: 4px 4px 0 0;
}
.ms-bar.on .ms-bar-stub { background: var(--accent, #ff2d87); border-style: solid; }
.ms-bar:focus-visible { outline: 3px solid var(--nb-ink, #0a0a0a); outline-offset: -2px; border-radius: 6px; }
.ms-axis { display: flex; gap: 4px; margin-top: -6px; }
.ms-axis.dense { gap: 2px; }
.ms-axis span {
  flex: 1 1 0; min-width: 0; text-align: center; white-space: nowrap;
  font-size: 12.5px; font-weight: 500; line-height: 1.3;
}
.ms-axis.dense span { font-size: 10.5px; }
.ms-axis span.on { font-weight: 800; }
.ms-detail {
  border: 2px solid var(--nb-ink, #0a0a0a); border-radius: 10px;
  background: var(--accent-soft, #ffe3ef); padding: 10px 12px;
  font-size: 14px; line-height: 1.35;
}
.ms-detail-n { font-weight: 700; overflow-wrap: anywhere; }

.ms-cups {
  display: flex; align-items: center; gap: 14px; padding: 16px;
  background: var(--nb-ink, #0a0a0a); color: #fff;
  border: 3px solid var(--nb-ink, #0a0a0a); border-radius: 14px;
  box-shadow: 4px 4px 0 var(--accent, #ff2d87);
}
.ms-cups-ico { flex: 0 0 auto; color: var(--accent, #ff2d87); }
.ms-cups-text { min-width: 0; }
.ms-cups-n { font-family: var(--font-display); font-weight: 900; font-size: 56px; line-height: 0.9; margin-top: 2px; }
.ms-cups-s { font-size: 13px; line-height: 1.35; margin-top: 4px; }
/* A text button, but a real tap target: the padding carries the height, the margin
   takes it back so the card does not grow by more than a line. */
.ms-cups-edit {
  display: inline-flex; align-items: center; min-height: 36px;
  margin: 2px 0 -8px; padding: 0; border: 0; background: none; cursor: pointer;
  color: #fff; font: inherit; font-size: 13px; font-weight: 700; line-height: 1.35;
  text-decoration: underline; text-underline-offset: 3px;
}
.ms-cups-edit:hover { color: var(--accent, #ff2d87); }
.ms-cups-edit:focus-visible { outline: 2px solid var(--accent, #ff2d87); outline-offset: 3px; border-radius: 4px; }
</style>
