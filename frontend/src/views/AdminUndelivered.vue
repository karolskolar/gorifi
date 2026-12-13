<script setup>
// „Nedodané" (PO 2026-12-13, learnings 18) — the roastery did not send a coffee.
//
// Three lists for one round:
//   1. „Čo nedorazilo" — every coffee still in the orders, by pack size, with who
//      ordered it. The admin decides BY HAND who goes without (PO): a number per
//      person, or one button for „nobody gets it". Two answers per coffee:
//      „Nedodané" (cancelled, the money goes back) or „Dodám neskôr" (late — the
//      line stays in the order and no longer holds the bag back).
//   1b. „Dodám neskôr" — what is still owed, to be ticked „Dodané" or cancelled.
//   2. „Nedodané položky" — what was taken out, each undoable until its refund went.
//   3. „Vrátiť peniaze" — who had already paid for a taken line. The money goes back
//      to the ACCOUNT (PO), and the admin ticks it here once the transfer is sent.
//
// Every rule lives in `backend/src/helpers/undelivered.js`; this view re-fetches the
// whole overview after each write rather than patching three lists in place.
import { ref, computed, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import api from '../api'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { variantText } from '@/lib/guest-cart'
import { fmtEur } from '@/lib/money'

const route = useRoute()
const router = useRouter()
const cycleId = route.params.id

const cycle = ref(null)
const products = ref([])
const records = ref([])
const refunds = ref([])
const later = ref([])
const loading = ref(true)
const error = ref('')
const busy = ref(false)
const filter = ref('')
const openKey = ref(null)
// „how many pieces of THIS line did not arrive", keyed `${kind}:${item_id}`.
const counts = ref({})
const note = ref('')

const lineKey = (line) => `${line.kind}:${line.item_id}`

async function load() {
  try {
    const data = await api.getUndelivered(cycleId)
    cycle.value = data.cycle
    products.value = data.products || []
    records.value = data.records || []
    refunds.value = data.refunds || []
    later.value = data.later || []
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
}

onMounted(load)

const canMark = computed(() => ['locked', 'completed'].includes(cycle.value?.status))

const visibleProducts = computed(() => {
  const q = filter.value.trim().toLowerCase()
  // A coffee with nothing left in any order has no line to act on.
  const withLines = products.value.filter((product) => product.lines.length > 0)
  if (!q) return withLines
  return withLines.filter((product) =>
    `${product.product_name} ${product.roastery || ''} ${product.purpose || ''}`.toLowerCase().includes(q))
})

function productLabel(product) {
  return `${product.product_name} · ${variantText(product)}`
}

function toggle(product) {
  openKey.value = openKey.value === product.key ? null : product.key
}

function countFor(line) {
  const raw = counts.value[lineKey(line)]
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? Math.min(n, line.quantity) : 0
}

function selectedCount(product) {
  return product.lines.reduce((sum, line) => sum + countFor(line), 0)
}

function fillAll(product) {
  const next = { ...counts.value }
  for (const line of product.lines) next[lineKey(line)] = line.quantity
  counts.value = next
}

function clearCounts(product) {
  const next = { ...counts.value }
  for (const line of product.lines) delete next[lineKey(line)]
  counts.value = next
}

async function markSelected(product) {
  if (busy.value || !canMark.value) return
  const chosen = product.lines.filter((line) => countFor(line) > 0)
  if (chosen.length === 0) return
  const pieces = selectedCount(product)
  if (!window.confirm(`Označiť ${pieces} ks „${productLabel(product)}" ako nedodané? Suma objednávok sa zníži.`)) return
  busy.value = true
  error.value = ''
  try {
    // One request per line, in order: each is its own transaction server-side, so a
    // refusal half-way leaves the earlier lines taken and the list reloads as it is.
    for (const line of chosen) {
      await api.markUndelivered(line.kind, line.item_id, countFor(line), note.value.trim() || null)
    }
    clearCounts(product)
  } catch (e) {
    error.value = e.message
  } finally {
    await load()
    busy.value = false
  }
}

// „Dodám neskôr" for the same numbers: the line stays, ticked and flagged.
async function laterSelected(product) {
  if (busy.value || !canMark.value) return
  // A line that is already late cannot be made late again.
  const chosen = product.lines.filter((line) => !line.deferred && countFor(line) > 0)
  if (chosen.length === 0) return
  const pieces = chosen.reduce((sum, line) => sum + countFor(line), 0)
  if (!window.confirm(`Označiť ${pieces} ks „${productLabel(product)}" ako „dodám neskôr"? Suma objednávok sa nemení.`)) return
  busy.value = true
  error.value = ''
  try {
    for (const line of chosen) {
      await api.markLater(line.kind, line.item_id, countFor(line))
    }
    clearCounts(product)
  } catch (e) {
    error.value = e.message
  } finally {
    await load()
    busy.value = false
  }
}

async function laterDelivered(line) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await api.resolveLater(line.kind, line.item_id)
  } catch (e) {
    error.value = e.message
  } finally {
    await load()
    busy.value = false
  }
}

async function laterUndelivered(line) {
  if (busy.value || !canMark.value) return
  if (!window.confirm(`„${line.product_name}" (${line.party}) už nepríde? Položka sa vyradí a suma objednávky sa zníži.`)) return
  busy.value = true
  error.value = ''
  try {
    await api.markUndelivered(line.kind, line.item_id, line.quantity, note.value.trim() || null)
  } catch (e) {
    error.value = e.message
  } finally {
    await load()
    busy.value = false
  }
}

// The party paid the ORIGINAL amount after the line was taken.
async function claimOverpaid(record) {
  if (busy.value) return
  if (!window.confirm(`${record.party}: bola zaplatená pôvodná suma, teda aj ${fmtEur(record.amount)} za túto položku? Suma sa zaradí na vrátenie.`)) return
  busy.value = true
  error.value = ''
  try {
    await api.claimUndeliveredOverpaid(record.id)
  } catch (e) {
    error.value = e.message
  } finally {
    await load()
    busy.value = false
  }
}

async function restore(record) {
  if (busy.value) return
  if (!window.confirm(`Vrátiť ${record.quantity} ks „${record.product_name}" späť do objednávky (${record.party})?`)) return
  busy.value = true
  error.value = ''
  try {
    await api.restoreUndelivered(record.id)
  } catch (e) {
    error.value = e.message
  } finally {
    await load()
    busy.value = false
  }
}

async function settle(refund) {
  if (busy.value) return
  if (!window.confirm(`Potvrdiť, že ${fmtEur(refund.amount)} bolo vrátených na účet (${refund.party})?`)) return
  busy.value = true
  error.value = ''
  try {
    await api.settleUndeliveredRefund(refund.kind, refund.id)
  } catch (e) {
    error.value = e.message
  } finally {
    await load()
    busy.value = false
  }
}

const recordsTotal = computed(() => records.value.reduce((sum, record) => sum + (Number(record.amount) || 0), 0))
const refundsTotal = computed(() => refunds.value.reduce((sum, refund) => sum + (Number(refund.amount) || 0), 0))

function partyLabel(row) {
  return row.via ? `${row.party} (hosť, cez ${row.via})` : row.party
}

function refundState(record) {
  if (record.refunded_at) return 'vrátené'
  if (record.refund_due) return 'čaká na vrátenie'
  return record.paid ? 'zaplatené už v zníženej sume' : 'nezaplatené — netreba vracať'
}
</script>

<template>
  <div class="min-h-screen bg-background">
    <header class="bg-primary text-primary-foreground shadow">
      <div class="max-w-5xl mx-auto px-4 py-4 flex items-center gap-3">
        <Button
          variant="ghost"
          size="icon"
          class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10"
          data-testid="undelivered-back"
          @click="router.push(`/admin/cycle/${cycleId}/distribution`)"
        >
          <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" />
          </svg>
        </Button>
        <h1 class="text-xl font-bold truncate">Nedodané - {{ cycle?.name || 'Načítavam...' }}</h1>
      </div>
    </header>

    <main class="max-w-5xl mx-auto px-4 py-6 space-y-8" data-testid="undelivered-page">
      <Alert v-if="error" variant="destructive" data-testid="undelivered-error">
        <AlertDescription>{{ error }}</AlertDescription>
      </Alert>
      <div v-if="loading" class="text-muted-foreground">Načítavam...</div>

      <template v-else>
        <Alert v-if="!canMark" data-testid="undelivered-open-note">
          <AlertDescription>
            Nedodané položky sa označujú až po uzavretí objednávok (stav „uzamknutý" alebo „ukončený").
          </AlertDescription>
        </Alert>

        <!-- 3 — who is owed money back. First on the page: it is the list with a debt in it. -->
        <section v-if="refunds.length" data-testid="undelivered-refunds">
          <h2 class="text-lg font-semibold">Vrátiť peniaze na účet</h2>
          <p class="text-sm text-muted-foreground mb-3">
            Zaplatili za kávu, ktorá nedorazila. Po odoslaní prevodu potvrďte vrátenie — spolu {{ fmtEur(refundsTotal) }}.
          </p>
          <div class="border rounded-lg divide-y bg-card">
            <div
              v-for="refund in refunds"
              :key="refund.kind + refund.id"
              class="flex items-center gap-3 px-4 py-3"
              :data-testid="`refund-row-${refund.kind}-${refund.id}`"
            >
              <div class="flex-1 min-w-0 font-medium">{{ partyLabel(refund) }}</div>
              <div class="font-semibold tabular-nums" data-testid="refund-amount">{{ fmtEur(refund.amount) }}</div>
              <Button
                size="sm"
                :disabled="busy"
                :data-testid="`refund-settle-${refund.kind}-${refund.id}`"
                @click="settle(refund)"
              >
                Vrátené na účet
              </Button>
            </div>
          </div>
        </section>

        <!-- 1 — what did not arrive, by coffee -->
        <section data-testid="undelivered-products">
          <h2 class="text-lg font-semibold">Čo nedorazilo</h2>
          <p class="text-sm text-muted-foreground mb-3">
            Vyberte kávu a pri každom, komu sa neujde, zadajte počet kusov. „Nedodané" položku vyradí a zníži sumu;
            „Dodám neskôr" ju v objednávke nechá a balík sa dá zabaliť a odovzdať bez nej.
          </p>
          <div class="flex flex-wrap items-center gap-3 mb-3">
            <input
              v-model="filter"
              type="search"
              placeholder="Hľadať kávu…"
              class="h-9 w-64 max-w-full rounded-md border border-input bg-background px-3 text-sm"
              data-testid="undelivered-filter"
            />
            <input
              v-model="note"
              type="text"
              maxlength="160"
              placeholder="Poznámka (napr. pražiareň nedodala)"
              class="h-9 flex-1 min-w-[14rem] rounded-md border border-input bg-background px-3 text-sm"
              data-testid="undelivered-note"
            />
          </div>

          <div v-if="visibleProducts.length === 0" class="text-sm text-muted-foreground">Žiadne položky.</div>
          <div v-else class="border rounded-lg divide-y bg-card">
            <div v-for="product in visibleProducts" :key="product.key" :data-testid="`product-${product.key}`">
              <button
                type="button"
                class="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-muted/50"
                :data-testid="`product-toggle-${product.key}`"
                @click="toggle(product)"
              >
                <div class="flex-1 min-w-0">
                  <div class="font-medium">{{ product.product_name }}</div>
                  <div class="text-xs text-muted-foreground">
                    {{ [product.roastery, product.purpose].filter(Boolean).join(' · ') }}
                  </div>
                </div>
                <Badge variant="outline">{{ variantText(product) }}</Badge>
                <span class="text-sm tabular-nums whitespace-nowrap">objednané {{ product.ordered }} ks</span>
                <span
                  v-if="product.later"
                  class="text-sm tabular-nums whitespace-nowrap text-amber-700"
                >neskôr {{ product.later }} ks</span>
                <span
                  v-if="product.undelivered"
                  class="text-sm tabular-nums whitespace-nowrap text-destructive"
                >nedodané {{ product.undelivered }} ks</span>
              </button>

              <div v-if="openKey === product.key" class="px-4 pb-4 bg-muted/30">
                <div class="flex flex-wrap items-center gap-2 py-3">
                  <Button
                    size="sm"
                    variant="outline"
                    :disabled="busy || !canMark"
                    :data-testid="`product-fill-${product.key}`"
                    @click="fillAll(product)"
                  >
                    Nedorazilo nič — vyplniť všetkým
                  </Button>
                  <Button size="sm" variant="ghost" :disabled="busy" @click="clearCounts(product)">Vynulovať</Button>
                </div>
                <div class="divide-y border rounded-md bg-card">
                  <div
                    v-for="line in product.lines"
                    :key="lineKey(line)"
                    class="flex items-center gap-3 px-3 py-2"
                    :data-testid="`line-${line.kind}-${line.item_id}`"
                  >
                    <div class="flex-1 min-w-0 text-sm">
                      {{ partyLabel(line) }}
                      <span v-if="line.deferred" class="text-xs text-amber-700"> · dodám neskôr</span>
                      <span v-else-if="line.handed_over" class="text-xs text-muted-foreground"> · už odovzdané</span>
                      <span v-else-if="line.packed" class="text-xs text-muted-foreground"> · už zabalené</span>
                    </div>
                    <span class="text-sm tabular-nums whitespace-nowrap">{{ line.quantity }} ks</span>
                    <label class="flex items-center gap-1 text-xs text-muted-foreground">
                      počet
                      <input
                        v-model.number="counts[lineKey(line)]"
                        type="number"
                        min="0"
                        :max="line.quantity"
                        step="1"
                        inputmode="numeric"
                        class="h-8 w-16 rounded-md border border-input bg-background px-2 text-sm text-foreground"
                        :data-testid="`line-count-${line.kind}-${line.item_id}`"
                      />
                    </label>
                  </div>
                </div>
                <div class="pt-3 flex flex-wrap gap-2">
                  <Button
                    variant="destructive"
                    :disabled="busy || !canMark || selectedCount(product) === 0"
                    :data-testid="`product-mark-${product.key}`"
                    @click="markSelected(product)"
                  >
                    Nedodané — vyradiť ({{ selectedCount(product) }} ks)
                  </Button>
                  <Button
                    variant="outline"
                    :disabled="busy || !canMark || selectedCount(product) === 0"
                    :data-testid="`product-later-${product.key}`"
                    @click="laterSelected(product)"
                  >
                    Dodám neskôr ({{ selectedCount(product) }} ks)
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 1b — what is still owed -->
        <section v-if="later.length" data-testid="undelivered-later">
          <h2 class="text-lg font-semibold">Dodám neskôr</h2>
          <p class="text-sm text-muted-foreground mb-3">
            Kávy, ktoré ešte dlhujete. Ostávajú v objednávke aj v jej sume.
          </p>
          <div class="border rounded-lg divide-y bg-card">
            <div
              v-for="line in later"
              :key="line.kind + line.item_id"
              class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3"
              :data-testid="`later-${line.kind}-${line.item_id}`"
            >
              <div class="flex-1 min-w-[12rem]">
                <div class="font-medium">{{ line.quantity }} × {{ line.product_name }} · {{ variantText(line) }}</div>
                <div class="text-xs text-muted-foreground">{{ partyLabel(line) }}</div>
              </div>
              <Button
                size="sm"
                :disabled="busy"
                :data-testid="`later-delivered-${line.kind}-${line.item_id}`"
                @click="laterDelivered(line)"
              >
                Dodané
              </Button>
              <Button
                size="sm"
                variant="outline"
                :disabled="busy || !canMark"
                :data-testid="`later-undelivered-${line.kind}-${line.item_id}`"
                @click="laterUndelivered(line)"
              >
                Nepríde — vyradiť
              </Button>
            </div>
          </div>
        </section>

        <!-- 2 — what was taken out -->
        <section data-testid="undelivered-records">
          <h2 class="text-lg font-semibold">Nedodané položky</h2>
          <p class="text-sm text-muted-foreground mb-3">
            <template v-if="records.length">Spolu {{ fmtEur(recordsTotal) }}. Položku možno vrátiť do objednávky, kým za ňu neboli vrátené peniaze.</template>
            <template v-else>Zatiaľ nič.</template>
          </p>
          <div v-if="records.length" class="border rounded-lg divide-y bg-card">
            <div
              v-for="record in records"
              :key="record.id"
              class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3"
              :data-testid="`record-${record.id}`"
            >
              <div class="flex-1 min-w-[12rem]">
                <div class="font-medium">{{ record.quantity }} × {{ record.product_name }} · {{ variantText(record) }}</div>
                <div class="text-xs text-muted-foreground">
                  {{ partyLabel(record) }} · {{ refundState(record) }}<template v-if="record.note"> · {{ record.note }}</template>
                </div>
              </div>
              <div class="tabular-nums whitespace-nowrap">{{ fmtEur(record.amount) }}</div>
              <!-- Taken while unpaid, paid since: did the money that arrived include
                   this line? Then it is owed back like any other. -->
              <Button
                v-if="!record.refund_due && record.paid"
                size="sm"
                variant="outline"
                :disabled="busy"
                :data-testid="`record-overpaid-${record.id}`"
                @click="claimOverpaid(record)"
              >
                Zaplatená pôvodná suma
              </Button>
              <Button
                size="sm"
                variant="outline"
                :disabled="busy || !!record.refunded_at"
                :data-testid="`record-restore-${record.id}`"
                @click="restore(record)"
              >
                Vrátiť do objednávky
              </Button>
            </div>
          </div>
        </section>
      </template>
    </main>
  </div>
</template>
