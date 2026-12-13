<script setup>
// What happened to lines of an order AFTER it was placed (PO 2026-12-13, learnings 18):
//   • „Dodáme neskôr" — the coffee is late; the line is still part of the order.
//   • „Nedodané"      — the roastery did not send it; the line was taken out, and the
//                        row says what happens to the money.
//
// ONE home for both audiences: the friend (locked own-order card, „Moje objednávky")
// and the guest (status page). `tone` picks the register — the friend portal speaks
// the impersonal vy-form, the guest surface the ty-form (CLAUDE.md, top). It renders
// NOTHING when there is nothing to say, so a caller mounts it unconditionally.
//
// Rows are `div`s on purpose: shipped specs count `li` inside the items card.
// Scoped styles with token FALLBACKS — it renders inside `.app` and `.modal-layer`.
import { computed } from 'vue'
import { lineSize } from '@/lib/order-lines.js'

const props = defineProps({
  // The server's `issues` block: { later: [...], undelivered: [...] } — or null.
  issues: { type: Object, default: null },
  tone: { type: String, default: 'vy' },
})

const later = computed(() => (Array.isArray(props.issues?.later) ? props.issues.later : []))
const undelivered = computed(() => (Array.isArray(props.issues?.undelivered) ? props.issues.undelivered : []))
const ty = computed(() => props.tone === 'ty')

const COPY = {
  vy: {
    later: 'Z pražiarne zatiaľ nedorazilo. Ostáva súčasťou objednávky a bude odovzdané dodatočne.',
    undelivered: 'Pražiareň tieto položky nedodala, z objednávky boli preto vyradené.',
    none: (a) => `suma na úhradu je o ${a} nižšia`,
    due: (a) => `na účet sa vráti ${a}`,
    done: (a) => `na účet vrátené ${a}`,
  },
  ty: {
    later: 'Z pražiarne zatiaľ nedorazilo. Ostáva súčasťou tvojej objednávky a dostaneš to dodatočne.',
    undelivered: 'Pražiareň tieto položky nedodala, preto sme ich z objednávky vyradili.',
    none: (a) => `suma na úhradu je o ${a} nižšia`,
    due: (a) => `na účet ti vrátime ${a}`,
    done: (a) => `na účet sme ti vrátili ${a}`,
  },
}
const copy = computed(() => (ty.value ? COPY.ty : COPY.vy))

// `€` on an item line, never `EUR` (CLAUDE.md §Frontend).
function eur(value) {
  const n = Number(value)
  return `${(Number.isFinite(n) ? n : 0).toFixed(2)} €`
}

function lineText(row) {
  const size = lineSize(row)
  return `${Number(row.quantity) || 0} × ${row.product_name || ''}${size ? ` · ${size}` : ''}`
}

function moneyText(row) {
  const say = copy.value[row.refund] || copy.value.none
  return say(eur(row.amount))
}
</script>

<template>
  <div v-if="later.length || undelivered.length" class="oi" data-testid="order-issues">
    <div v-if="later.length" class="oi-box oi-later" data-testid="order-issues-later">
      <div class="oi-t">Dodáme neskôr</div>
      <div class="oi-s">{{ copy.later }}</div>
      <div v-for="(row, i) in later" :key="'l' + i" class="oi-row" data-testid="order-issue-later">
        {{ lineText(row) }}
      </div>
    </div>
    <div v-if="undelivered.length" class="oi-box oi-und" data-testid="order-issues-undelivered">
      <div class="oi-t">Nedodané</div>
      <div class="oi-s">{{ copy.undelivered }}</div>
      <div v-for="(row, i) in undelivered" :key="'u' + i" class="oi-row" data-testid="order-issue-undelivered">
        <span class="oi-name">{{ lineText(row) }}</span>
        <span class="oi-money">{{ moneyText(row) }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.oi { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
.oi-box {
  border: 2px solid var(--nb-ink, #0a0a0a);
  border-radius: 10px;
  padding: 10px 12px;
  line-height: 1.35;
  overflow-wrap: anywhere;
}
.oi-later { background: #fff6d6; }
.oi-und { background: #ffe3e0; }
.oi-t { font-weight: 800; font-size: 14px; }
.oi-s { font-size: 13px; opacity: .8; margin: 2px 0 6px; }
.oi-row { font-size: 14px; padding: 2px 0; }
.oi-name { font-weight: 600; }
.oi-money { display: block; font-size: 13px; opacity: .8; }
</style>
