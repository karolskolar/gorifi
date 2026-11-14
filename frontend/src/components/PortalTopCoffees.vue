<script setup>
// 22 §UC-TC-002/003 — „TOP 5 KÁV", THE WHOLE VIEW (TC-T3).
//
// The circle's favourite coffees per type, ranked by their share of the type's sales
// while they were on offer. Composed from the prototype's `Main.dc.html` (phone) and
// `Desktop.dc.html` (≥ 768 px); its NUMBERS are sample data — everything shown here
// comes from `GET /api/top-coffees` (`backend/src/helpers/top-coffees.js` is the one
// home of the metric; this file computes nothing but the Slovak spelling of a share).
//
// ⚠ ONE ROW SHAPE, TWO LIST LENGTHS (PO 2026-11-14, 22 §UC-TC-002 item 4) — and the SAME
// on a phone and a desktop:
//   · A ROW is always rank, name, share — and right after the name, in small light type,
//     „v ponuke 4 z 10". Nothing else, in either state: no bar, no note, no tie label.
//   · `top-expand` (the ONE button under the list, only when the type has MORE eligible
//     coffees than `top`) ADDS ROWS and does nothing else: the first `top` entries ⇄ the
//     whole eligible ranking. ~~It also swapped in a detail block per row (bar, the full
//     „V ponuke v X z N objednávok" sentence, the D7 note, „Delené N. miesto"), the
//     meaning sentence and the card~~ — withdrawn by the PO the same day (third staging
//     look: the expanded rows were too tall). A tie reads off the repeated rank number;
//     the Caramelo merge is a „Dobré vedieť" line of the card.
//   · The „Ako sa to počíta" card (with `top-meaning` as its lead) is its OWN disclosure:
//     the „Ako sa to počíta?" link opens it (`howOpen`) and scrolls to it. It is also
//     shown wherever there is no ranking at all.
// ~~A per-row chevron on a phone / an always-open detail on a desktop~~ is gone, and so
// is the `matchMedia` branch that carried it: the two layouts no longer differ in
// semantics, so CSS alone scales them. The CUT lives HERE — `items.slice(0, top)` — the
// helper returns the whole list (its header says the same).
//
// ⚠ D11: the payload carries shares and round counts ONLY. Never add a kilogram, a
// pack count or a price to this screen — the PO's rule is that the friend surface never
// shows volumes, and the server deliberately has nothing of the kind to give.
//
// ⚠ ONE COMPONENT, the `PortalExplainer.vue` shape: the session mounts it with `v-if`
// on `view === 'top'`, so every entry to the view is a fresh mount and a fresh read
// (§UC-TC-002 item 5), and a logout — which destroys the session subtree — destroys
// this state too. It owns its fetch (`loadSeq`-guarded), the selected type,
// `showAll` and `howOpen`; nothing of it lives in the session, a plain `<script>` block or
// storage — so every entry to the view starts compact, with the card closed.
//
// ⚠ NOT A DIRECT CHILD OF `.app` (it renders inside the session's page column) and it
// declares no `fixed`/`sticky`/`z-*` of its own, so the `.app > *` cascade cannot reach
// it from any future call site either. The type strip is modelled on the catalogue's
// `.cat-tabs`/`.tab` (theme `.tab`/`.tab.on` buttons) but is NOT `.cat-tabs`: that class
// is `position:sticky; z-index:40`, which this short page does not want under its
// „Ako sa to počíta?" jump.
//
// ⚠ Copy: the explanation card is the prototype's text (TY/vy-neutral, no gendered
// participle, no „kolo/cyklus", nothing matching /uzamk/i) — ~~VERBATIM~~ except the
// EXAMPLE, which the PO re-worded on 2026-11-14 so it says the 10 kg is a SUM over every
// order the coffee was offered in, at least two; the same day added `top-meaning`, the
// one sentence above the list saying what the percentage is. The last two „Dobré
// vedieť" lines are the number-free V8 ones (22 §UC-TC-002 item 2a, §UC-TC-003). No period label
// after the order count (D6). Coffee NAMES are catalogue free text and render in
// `data-user-copy` spans (FUP-T22), so the vocabulary sweep reads only the app's copy.
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import api from '@/api'
import { ordersLabel } from '@/lib/plural'
import NeoIcon from '@/components/neo/NeoIcon.vue'

const EMPTY_TEXT = 'Rebríček sa zobrazí, keď budú aspoň dve uzavreté objednávky.'
// 22 §UC-TC-002 item 2a (PO 2026-11-14): what the number beside a coffee IS, in one
// sentence. ~~Above the list~~ → ~~with the expanded ranking only~~ → the LEAD of the
// „Ako sa to počíta" card (PO 2026-11-14, third look): the list is rank, name and number.
const MEANING_TEXT = 'Percento ukazuje, akú časť všetkého predaného v tomto type tvorila daná káva – spolu za všetky objednávky, v ktorých bola v ponuke.'

const data = ref(null)
const loading = ref(true)
const error = ref(false)
const selectedKey = ref(null)
// false = the first `top` rows, true = every eligible coffee — the SAME rows, only more
// of them. It belongs to the view, not to a type — switching type keeps it.
const showAll = ref(false)
// The explanation card's own disclosure, raised by the „Ako sa to počíta?" link only.
// Independent of `showAll`: the button adds rows and nothing else.
const howOpen = ref(false)

// ── the fetch ─────────────────────────────────────────────────────────────────
// `loadSeq` — a retry while a read is in flight, or an unmount, must never let the
// older answer land last (CLAUDE.md §Frontend: a reused loader needs a sequence guard).
let loadSeq = 0
async function load() {
  const seq = ++loadSeq
  loading.value = true
  error.value = false
  try {
    const res = await api.getTopCoffees()
    if (seq !== loadSeq) return
    data.value = res
    // Keep the friend's type across a retry when it still has a tab; else the first.
    const keys = tabs.value.map((t) => t.key)
    if (!keys.includes(selectedKey.value)) selectedKey.value = keys[0] ?? null
  } catch (e) {
    if (seq !== loadSeq) return
    error.value = true
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

onMounted(load)

onBeforeUnmount(() => {
  loadSeq += 1 // a late answer has nowhere to land
})

// ── derived ───────────────────────────────────────────────────────────────────
/** A type nobody ever offered has no tab (§UC-TC-002 item 1). */
const tabs = computed(() => (data.value?.types || []).filter((t) => t.orders_count > 0))
const selectedType = computed(() => tabs.value.find((t) => t.key === selectedKey.value) || null)

/** THE CUT (22 §D5): compact = the first `top` entries, expanded = every eligible one. */
const shownItems = computed(() => {
  const type = selectedType.value
  if (!type) return []
  return showAll.value ? type.items : type.items.slice(0, type.top)
})
/** More eligible coffees than the compact list shows? Only then is there a button. */
const hasMore = computed(() => !!selectedType.value && selectedType.value.items.length > selectedType.value.top)
/** Is a ranking on screen right now? (Not while loading, failed, or empty.) */
const listRendered = computed(() => !(loading.value && !data.value) && !error.value && shownItems.value.length > 0)
// The explanation card: once the friend asked for it (`howOpen`) — and whenever there is
// NO ranking on screen (the empty and error states), where it is the page's only content.
const showHow = computed(() => howOpen.value || (!loading.value && !listRendered.value))

const tabId = (key) => `tc-tab-${key}`
const PANEL_ID = 'tc-panel'
const LIST_ID = 'tc-list'

function select(key) {
  selectedKey.value = key
}

// The WAI-ARIA tabs keyboard contract: arrows move AND select, Home/End jump.
function onTabKey(event, index) {
  const list = tabs.value
  if (!list.length) return
  let next = null
  if (event.key === 'ArrowRight') next = (index + 1) % list.length
  else if (event.key === 'ArrowLeft') next = (index - 1 + list.length) % list.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = list.length - 1
  if (next === null) return
  event.preventDefault()
  select(list[next].key)
  const el = event.currentTarget?.parentElement?.querySelectorAll('[role="tab"]')[next]
  if (el) el.focus()
}

const expandEl = ref(null)
async function toggleAll() {
  showAll.value = !showAll.value
  if (showAll.value) return
  // Collapsing a long list from its foot would leave the friend looking at whatever
  // slid up into the viewport; keep the control they just pressed in sight.
  await nextTick()
  expandEl.value?.scrollIntoView({ block: 'nearest' })
}

/** „25,2 %" — Slovak decimal comma, ONE decimal always, an ordinary space before %. */
function fmtShare(share) {
  const n = Number(share)
  return `${(Number.isFinite(n) ? n : 0).toFixed(1).replace('.', ',')} %`
}

// In how many orders the coffee was on offer — as short as it stays readable; the line
// above the list („Top 5 · 10 objednávok") says what the second number counts.
const offeredShort = (item, type) => `v ponuke ${item.offered_count} z ${type.orders_count}`

// ── „Ako sa to počíta?" — an in-page jump ─────────────────────────────────────
// `href="#vypocet"` stays for semantics and a middle-click, but the click scrolls in
// JS: a bare hash change would push a history entry the router then has to resolve.
// The card is closed until asked for, so the link OPENS it first, then scrolls. It never
// closes it (a second press only scrolls) and never touches the list's length.
const howEl = ref(null)
async function jumpToHow(event) {
  event.preventDefault()
  howOpen.value = true
  await nextTick()
  const el = howEl.value
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  el.focus({ preventScroll: true })
}
</script>

<template>
  <div class="tc" data-testid="portal-top-coffees">
    <section class="tc-head">
      <h1 class="h-screen tc-h1">Top 5 <span class="hl">káv</span></h1>
      <a href="#vypocet" class="tc-how-link" data-testid="top-how-link" @click="jumpToHow">
        <NeoIcon name="help" :size="18" />
        Ako sa to počíta?
      </a>
    </section>

    <!-- LOADING -->
    <p v-if="loading && !data" class="sub tc-state" data-testid="top-loading">Načítavam rebríček…</p>

    <!-- ERROR — the message and the retry share one scope. -->
    <div v-else-if="error" class="banner danger" role="alert" data-testid="top-error">
      <span class="dot" aria-hidden="true"></span>
      <div class="tc-error-body">
        <div>Rebríček sa nepodarilo načítať.</div>
        <button type="button" class="btn" :disabled="loading" data-testid="top-retry" @click="load">Skúsiť znova</button>
      </div>
    </div>

    <!-- NO TYPE AT ALL (a database with no counted round) -->
    <p v-else-if="!tabs.length" class="sub tc-state" data-testid="top-empty">{{ EMPTY_TEXT }}</p>

    <template v-else>
      <!-- THE TYPE TABS (§UC-TC-002 item 1): one row, horizontally scrolling on a phone. -->
      <div class="tc-tabs" role="tablist" aria-label="Typ kávy" data-testid="top-tabs">
        <button
          v-for="(t, i) in tabs"
          :id="tabId(t.key)"
          :key="t.key"
          type="button"
          role="tab"
          class="tab"
          :class="{ on: t.key === selectedKey }"
          :aria-selected="t.key === selectedKey ? 'true' : 'false'"
          :aria-controls="PANEL_ID"
          :tabindex="t.key === selectedKey ? 0 : -1"
          :data-type="t.key"
          @click="select(t.key)"
          @keydown="onTabKey($event, i)"
        >{{ t.label }}</button>
      </div>

      <section
        v-if="selectedType"
        :id="PANEL_ID"
        class="tc-panel"
        role="tabpanel"
        :aria-labelledby="tabId(selectedType.key)"
        data-testid="top-panel"
      >
        <!-- D6: „Top {top} · {N} objednávok" and nothing after it — no period label.
             Expanded, the list is no longer a Top N, so the line says what it is — but
             only when expanding ADDED something: a type with at most `top` eligible
             coffees shows the same rows either way and stays a „Top N". -->
        <p class="tc-line" data-testid="top-line">{{ showAll && hasMore ? 'Celý rebríček' : `Top ${selectedType.top}` }} · {{ ordersLabel(selectedType.orders_count) }}</p>

        <p v-if="!selectedType.items.length" class="sub tc-state" data-testid="top-empty">{{ EMPTY_TEXT }}</p>

        <template v-if="selectedType.items.length">
          <ol :id="LIST_ID" class="tc-list" :aria-label="selectedType.label" data-testid="top-list">
            <li
              v-for="(item, index) in shownItems"
              :key="`${selectedType.key}:${index}`"
              class="tc-item"
              :class="{ first: item.rank === 1 }"
              data-testid="top-item"
              :data-rank="item.rank"
            >
              <!-- The SAME row in both states; nothing in the list is a control. -->
              <div class="tc-row" data-testid="top-row">
                <span class="tc-rank" data-testid="top-rank">{{ item.rank }}</span>
                <!-- The short „v ponuke" text is a SIBLING of the name, never inside it:
                     `top-name` stays the catalogue's text and nothing else. -->
                <span class="tc-text">
                  <span class="tc-name" data-testid="top-name"><span data-user-copy>{{ item.name }}</span></span>
                  {{ ' ' }}<span class="tc-avail" data-testid="top-offered">{{ offeredShort(item, selectedType) }}</span>
                </span>
                <span class="tc-share" data-testid="top-share">{{ fmtShare(item.share) }}</span>
              </div>
            </li>
          </ol>

          <!-- THE ONE CONTROL: the first `top` rows ⇄ every eligible coffee. It adds rows
               and nothing else, so a type with nothing more to add has no button. -->
          <button
            v-if="hasMore"
            ref="expandEl"
            type="button"
            class="btn block tc-expand"
            :aria-expanded="showAll ? 'true' : 'false'"
            :aria-controls="LIST_ID"
            data-testid="top-expand"
            @click="toggleAll"
          >
            {{ showAll ? 'Zobraziť menej' : 'Zobraziť všetky kávy' }}
            <span class="tc-chev" :class="{ open: showAll }" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6" /></svg>
            </span>
          </button>
        </template>
      </section>
    </template>

    <!-- ══ 22 §UC-TC-003 — „AKO SA TO POČÍTA" (the prototype's copy, verbatim) ══
         Opened by the link above, and shown wherever there is no ranking at all. -->
    <section v-if="showHow" id="vypocet" ref="howEl" class="card tc-how" tabindex="-1" data-testid="top-how">
      <h2 class="tc-how-h">Ako sa to počíta</h2>
      <p class="tc-meaning" data-testid="top-meaning">{{ MEANING_TEXT }}</p>

      <div class="p2-step">
        <div class="ico" aria-hidden="true"><NeoIcon name="list" :size="22" /><span class="n">1</span></div>
        <div class="tc-step-text">
          <div class="tc-step-t">Berú sa len objednávky, v ktorých bola káva v ponuke.</div>
          <div class="tc-step-s">Káva, ktorá bola v ponuke iba pár mesiacov, tak nie je v nevýhode oproti stálici.</div>
        </div>
      </div>

      <div class="p2-step">
        <div class="ico" aria-hidden="true"><NeoIcon name="percent" /><span class="n">2</span></div>
        <div class="tc-step-text">
          <div class="tc-step-t">Podiel = predané z tejto kávy ÷ všetko predané v rovnakom type.</div>
          <div class="tc-step-s">Sčítava sa to za všetky tieto objednávky naraz, takže väčšia objednávka zaváži viac.</div>
        </div>
      </div>

      <div class="tc-example">
        <div class="tc-kicker">Príklad s vymyslenými číslami</div>
        <div class="tc-example-text">Káva bola v ponuke v 3 objednávkach. Vo všetkých troch sa spolu predalo 10 kg espressa, z toho 2,5 kg pripadlo na túto kávu.</div>
        <div class="tc-formula">2,5 kg ÷ 10 kg = 25 %</div>
        <div class="tc-example-text">Sčítavajú sa vždy všetky objednávky, v ktorých bola káva v ponuke – najmenej dve.</div>
      </div>

      <div class="p2-step">
        <div class="ico" aria-hidden="true"><NeoIcon name="check" :size="22" /><span class="n">3</span></div>
        <div class="tc-step-text">
          <div class="tc-step-t">Do rebríčka ide káva, ktorá bola v ponuke aspoň v 2 objednávkach.</div>
          <div class="tc-step-s">Jedna vydarená objednávka na umiestnenie nestačí.</div>
        </div>
      </div>

      <div class="tc-good">
        <div class="tc-kicker">Dobré vedieť</div>
        <ul class="tc-good-list">
          <li>Všetky praženia Brazil Caramelo sa počítajú ako jedna káva.</li>
          <li>Kapsule sa počítajú na balenia, ostatné kávy na kilogramy.</li>
          <li>Typ kávy, ktorý pribudol neskôr, sa počíta len z objednávok, v ktorých bol v ponuke.</li>
          <li>Rebríček sa prepočíta po každej uzavretej objednávke.</li>
        </ul>
      </div>
    </section>
  </div>
</template>

<style scoped>
/* Tokens only (the theme's `:root`/`.app` block); every value below is the prototype's. */
.tc { display: flex; flex-direction: column; gap: 12px; padding-bottom: 12px; }
.tc-head { display: flex; flex-direction: column; gap: 2px; }
.tc-h1 { font-size: 46px; line-height: 0.95; }
.tc-how-link {
  align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; min-height: 44px;
  font-weight: 700; font-size: 14px; line-height: 1.2; color: var(--nb-ink);
  text-decoration: underline; text-decoration-color: var(--accent);
  text-decoration-thickness: 3px; text-underline-offset: 4px;
}
.tc-state { margin: 0; font-size: 14px; line-height: 1.4; }
.tc-error-body { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; min-width: 0; }

/* The type strip — the `.cat-tabs` shape without its sticky/z-index. */
.tc-tabs { display: flex; gap: 6px; overflow-x: auto; padding: 2px 2px 6px; scrollbar-width: none; }
.tc-tabs::-webkit-scrollbar { display: none; }
.tc-tabs .tab { flex-shrink: 0; min-height: 44px; padding: 7px 10px; line-height: 1.2; }

.tc-panel { display: flex; flex-direction: column; gap: 10px; }
.tc-line { margin: 0; font-size: 13px; line-height: 1.3; color: var(--ink-dim); }
.tc-meaning { margin: 0; font-size: 13.5px; line-height: 1.4; color: var(--nb-ink); overflow-wrap: anywhere; }

.tc-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 9px; }
.tc-item { background: var(--surface); border: 3px solid var(--nb-ink); border-radius: 12px; box-shadow: 3px 3px 0 var(--nb-ink); min-width: 0; }
.tc-item.first { box-shadow: 4px 4px 0 var(--accent); }

.tc-row {
  box-sizing: border-box; min-height: 50px; display: flex; align-items: center; gap: 10px;
  padding: 7px 10px; color: var(--nb-ink);
  font-family: var(--font-body); font-size: 15px; line-height: 1.25;
}
.tc-rank {
  width: 32px; height: 32px; flex-shrink: 0; box-sizing: border-box; border: 3px solid var(--nb-ink); border-radius: 8px;
  display: flex; align-items: center; justify-content: center; padding-bottom: 3px;
  font-family: var(--font-display); font-weight: 900; font-size: 24px; line-height: 1;
  background: var(--surface); color: var(--nb-ink);
}
.tc-item.first .tc-rank { background: var(--accent); color: var(--accent-ink); }
/* Name and the short „v ponuke" text flow as ONE inline run: the small text sits right
   after the name and, when the name fills the line, drops under it as a unit. */
.tc-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.tc-name { font-weight: 700; }
.tc-avail { font-size: 12px; font-weight: 400; color: var(--ink-dim); white-space: nowrap; }
.tc-share {
  flex-shrink: 0; white-space: nowrap; padding-bottom: 3px;
  font-family: var(--font-display); font-weight: 800; font-size: 25px; line-height: 1;
}
.tc-expand { gap: 8px; }
.tc-chev { display: flex; flex-shrink: 0; transition: transform .12s ease; }
.tc-chev.open { transform: rotate(180deg); }

/* „Ako sa to počíta" — the `.card` frame and the explainer's `.p2-step` boxes. */
.tc-how { padding: 18px 16px; display: flex; flex-direction: column; gap: 20px; margin-top: 12px; scroll-margin-top: 12px; }
.tc-how:focus { outline: none; }
.tc-how:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
.tc-how-h { margin: 0; font-family: var(--font-display); font-weight: 800; text-transform: uppercase; font-size: 30px; line-height: 1; }
.tc-step-text { min-width: 0; overflow-wrap: anywhere; }
.tc-step-t { font-weight: 700; font-size: 15px; line-height: 1.3; }
.tc-step-s { margin-top: 4px; font-size: 13.5px; line-height: 1.4; color: var(--ink-dim); }
.tc-example {
  border: 2px solid var(--nb-ink); border-radius: 10px; background: var(--accent-soft);
  padding: 12px 14px; display: flex; flex-direction: column; gap: 6px;
}
.tc-kicker { font-size: 12px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase; line-height: 1.3; }
.tc-example-text { font-size: 13.5px; line-height: 1.4; color: rgba(10, 10, 10, 0.8); }
.tc-formula { font-family: var(--font-mono); font-size: 15px; font-weight: 700; line-height: 1.3; }
.tc-good { border-top: 2px dashed rgba(10, 10, 10, 0.35); padding-top: 16px; display: flex; flex-direction: column; gap: 8px; }
.tc-good-list {
  margin: 0; padding-left: 18px; list-style: disc; display: flex; flex-direction: column; gap: 6px;
  font-size: 13.5px; line-height: 1.4; color: rgba(10, 10, 10, 0.8);
}

/* ── DESKTOP (≥ 768 px): the same rows, scaled (the prototype's `Desktop.dc.html`
   two-column row went with the always-open detail, PO 2026-11-14) ── */
@media (min-width: 768px) {
  .tc { gap: 26px; max-width: 760px; width: 100%; margin: 0 auto; }
  .tc-head { gap: 10px; }
  .tc-h1 { font-size: clamp(2.9rem, 6vw, 4rem); }
  .tc-how-link { font-size: 15px; }
  .tc-tabs { flex-wrap: wrap; gap: 10px; overflow-x: visible; }
  .tc-tabs .tab { flex: 1 1 150px; justify-content: center; font-size: 15px; padding: 10px 14px; min-height: 48px; }
  .tc-panel { gap: 14px; }
  .tc-line { font-size: 14px; }
  .tc-list { gap: 12px; }
  .tc-item { border-radius: 14px; }
  .tc-row { min-height: 60px; gap: 14px; padding: 10px 16px 10px 12px; font-size: 17px; }
  .tc-rank { width: 40px; height: 40px; border-radius: 10px; font-size: 30px; padding-bottom: 4px; }
  .tc-avail { font-size: 13px; }
  .tc-share { font-size: 32px; }
  .tc-how { padding: 24px; gap: 24px; margin-top: 6px; }
}
</style>
