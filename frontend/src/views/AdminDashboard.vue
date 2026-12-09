<script setup>
import { ref, computed, onMounted, watchEffect } from 'vue'
import { useRouter } from 'vue-router'
import api from '../api'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'

const router = useRouter()
const mobileMenuOpen = ref(false)
const cycles = ref([])
const loading = ref(true)
const error = ref('')
const showArchive = ref(false)
const showNewCycleModal = ref(false)
const newCycleName = ref('')
const newCycleType = ref('coffee')
const bakeryProducts = ref([])
const selectedBakeryProductIds = ref([])
const bakeryProductSearch = ref('')
// PC-T8 (12 §UC-PC-012): coffee cycles pick their products from the catalog.
// Default: NOTHING ticked — the admin searches and ticks (PO 2026-09-30; was
// „all pre-ticked", 12 §UC-PC-012 as shipped). Retired products are never
// offered (the list is loaded with status='available').
const coffeeProducts = ref([])
const selectedCoffeeProductIds = ref([])
const coffeeProductSearch = ref('')
const newCycleStatus = ref('open')
const newCyclePlanNote = ref('')

const pendingInvitationsCount = ref(0)

const activeCycles = computed(() => cycles.value.filter(c => c.status !== 'completed'))
const archivedCycles = computed(() => cycles.value.filter(c => c.status === 'completed'))

// Delete confirmation
const showDeleteModal = ref(false)
const deletingCycleId = ref(null)
const deletingCycleName = ref('')

onMounted(async () => {
  await loadCycles()
  await loadPendingInvitations()
})

async function loadPendingInvitations() {
  try {
    const pending = await api.getInvitations('pending')
    pendingInvitationsCount.value = Array.isArray(pending) ? pending.length : 0
  } catch (e) {
    // Non-critical — don't block the dashboard on this
  }
}

// Set page title
watchEffect(() => {
  document.title = 'Gorifi Admin'
})

async function loadCycles() {
  loading.value = true
  try {
    cycles.value = await api.getCycles()
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
}

async function openNewCycleModal() {
  showNewCycleModal.value = true
  newCycleType.value = 'coffee'
  selectedBakeryProductIds.value = []
  bakeryProductSearch.value = ''
  coffeeProducts.value = []
  selectedCoffeeProductIds.value = []
  coffeeProductSearch.value = ''
  newCycleStatus.value = 'open'
  newCyclePlanNote.value = ''
  // Load bakery products for picker
  try {
    bakeryProducts.value = await api.getBakeryProducts()
  } catch (e) {
    // Non-critical
  }
  // Load the coffee catalog for the picker — available only, none ticked
  // (selectedCoffeeProductIds was reset above; PO 2026-09-30).
  try {
    coffeeProducts.value = await api.getCatalogProducts({ status: 'available' })
  } catch (e) {
    // Non-critical
  }
}

function toggleBakeryProduct(id) {
  const idx = selectedBakeryProductIds.value.indexOf(id)
  if (idx >= 0) {
    selectedBakeryProductIds.value.splice(idx, 1)
  } else {
    selectedBakeryProductIds.value.push(id)
  }
}

const filteredBakeryProducts = computed(() => {
  if (!bakeryProductSearch.value.trim()) return bakeryProducts.value
  const q = bakeryProductSearch.value.toLowerCase()
  return bakeryProducts.value.filter(p => p.name.toLowerCase().includes(q))
})

function toggleCoffeeProduct(id) {
  const idx = selectedCoffeeProductIds.value.indexOf(id)
  if (idx >= 0) {
    selectedCoffeeProductIds.value.splice(idx, 1)
  } else {
    selectedCoffeeProductIds.value.push(id)
  }
}

const filteredCoffeeProducts = computed(() => {
  if (!coffeeProductSearch.value.trim()) return coffeeProducts.value
  const q = coffeeProductSearch.value.toLowerCase()
  return coffeeProducts.value.filter(p => p.name.toLowerCase().includes(q))
})

async function createCycle() {
  if (!newCycleName.value.trim()) return

  try {
    const data = {
      name: newCycleName.value,
      type: newCycleType.value,
      status: newCycleStatus.value,
      plan_note: newCyclePlanNote.value || null
    }
    if (newCycleType.value === 'bakery') {
      data.bakery_product_ids = selectedBakeryProductIds.value
    }
    if (newCycleType.value === 'coffee') {
      data.coffee_product_ids = selectedCoffeeProductIds.value
    }
    await api.createCycle(data)
    newCycleName.value = ''
    newCycleStatus.value = 'open'
    newCyclePlanNote.value = ''
    showNewCycleModal.value = false
    await loadCycles()
  } catch (e) {
    error.value = e.message
  }
}

function confirmDeleteCycle(cycle) {
  deletingCycleId.value = cycle.id
  deletingCycleName.value = cycle.name
  showDeleteModal.value = true
}

async function deleteCycle() {
  try {
    await api.deleteCycle(deletingCycleId.value)
    showDeleteModal.value = false
    await loadCycles()
  } catch (e) {
    error.value = e.message
    showDeleteModal.value = false
  }
}

async function logout() {
  await api.logout()
  localStorage.removeItem('adminToken')
  router.push('/admin')
}

function getStatusVariant(status) {
  switch (status) {
    case 'planned': return 'outline'
    case 'open': return 'default'
    case 'locked': return 'secondary'
    case 'completed': return 'outline'
    default: return 'outline'
  }
}

function getStatusText(status) {
  switch (status) {
    case 'planned': return 'Plánovaný'
    case 'open': return 'Otvorený'
    case 'locked': return 'Uzamknutý'
    case 'completed': return 'Dokončený'
    default: return status
  }
}
</script>

<template>
  <div class="min-h-screen bg-background">
    <!-- Header -->
    <header class="bg-primary text-primary-foreground shadow">
      <div class="max-w-7xl mx-auto px-4 py-4 flex justify-between items-center">
        <h1 class="text-xl font-bold">Gorifi - Admin</h1>
        <!-- Desktop nav -->
        <div class="hidden md:flex items-center gap-2">
          <Button variant="ghost" @click="router.push('/admin/analytics/coffee')" class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10">
            Štatistiky
          </Button>
          <Button variant="ghost" @click="router.push('/admin/friends')" class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10">
            Priatelia
          </Button>
          <Button variant="ghost" @click="router.push('/admin/catalog')" class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10">
            Katalóg
          </Button>
          <Button variant="ghost" @click="router.push('/admin/bakery-products')" class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10">
            Pekáreň
          </Button>
          <Button variant="ghost" @click="router.push('/admin/vouchers')" class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10">
            Vouchery
          </Button>
          <Button variant="ghost" @click="router.push('/admin/friend-groups')" class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10">
            Skupiny
          </Button>
          <Button variant="ghost" @click="router.push('/admin/invitations')" class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10">
            Pozvánky
          </Button>
          <!-- 21 §UC-WA-009 (WA-T8): the composer is linked from the dashboard. -->
          <Button variant="ghost" data-testid="admin-whatsapp-composer-link" @click="router.push('/admin/whatsapp')" class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10">
            Správy
          </Button>
          <Button variant="ghost" @click="router.push('/admin/settings')" class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10">
            Nastavenia
          </Button>
          <Button variant="ghost" @click="logout" class="text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10">
            Odhlásiť sa
          </Button>
        </div>
        <!-- Mobile hamburger -->
        <button @click="mobileMenuOpen = !mobileMenuOpen" class="md:hidden p-2 rounded hover:bg-primary-foreground/10 transition-colors">
          <svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path v-if="!mobileMenuOpen" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16" />
            <path v-else stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
      <!-- Mobile menu dropdown -->
      <div v-if="mobileMenuOpen" class="md:hidden border-t border-primary-foreground/10 px-4 py-2 space-y-1">
        <button @click="router.push('/admin/analytics/coffee'); mobileMenuOpen = false" class="block w-full text-left px-3 py-2 rounded text-sm text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-colors">Štatistiky</button>
        <button @click="router.push('/admin/friends'); mobileMenuOpen = false" class="block w-full text-left px-3 py-2 rounded text-sm text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-colors">Priatelia</button>
        <button @click="router.push('/admin/catalog'); mobileMenuOpen = false" class="block w-full text-left px-3 py-2 rounded text-sm text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-colors">Katalóg</button>
        <button @click="router.push('/admin/bakery-products'); mobileMenuOpen = false" class="block w-full text-left px-3 py-2 rounded text-sm text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-colors">Pekáreň</button>
        <button @click="router.push('/admin/vouchers'); mobileMenuOpen = false" class="block w-full text-left px-3 py-2 rounded text-sm text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-colors">Vouchery</button>
        <button @click="router.push('/admin/friend-groups'); mobileMenuOpen = false" class="block w-full text-left px-3 py-2 rounded text-sm text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-colors">Skupiny</button>
        <button @click="router.push('/admin/invitations'); mobileMenuOpen = false" class="block w-full text-left px-3 py-2 rounded text-sm text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-colors">Pozvánky</button>
        <button @click="router.push('/admin/whatsapp'); mobileMenuOpen = false" class="block w-full text-left px-3 py-2 rounded text-sm text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-colors">Správy</button>
        <button @click="router.push('/admin/settings'); mobileMenuOpen = false" class="block w-full text-left px-3 py-2 rounded text-sm text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-colors">Nastavenia</button>
        <button @click="logout(); mobileMenuOpen = false" class="block w-full text-left px-3 py-2 rounded text-sm text-primary-foreground/70 hover:text-primary-foreground hover:bg-primary-foreground/10 transition-colors">Odhlásiť sa</button>
      </div>
    </header>

    <!-- Main content -->
    <main class="max-w-7xl mx-auto px-4 py-8">
      <!-- Pending invitations callout -->
      <button
        v-if="pendingInvitationsCount > 0"
        @click="router.push('/admin/invitations')"
        class="w-full mb-6 flex items-center gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-left transition-colors hover:bg-amber-100"
      >
        <svg class="w-5 h-5 shrink-0 text-amber-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
        </svg>
        <div class="min-w-0 flex-1">
          <p class="text-sm font-semibold text-amber-900">
            {{ pendingInvitationsCount }}
            {{ pendingInvitationsCount === 1 ? 'čakajúca pozvánka' : (pendingInvitationsCount < 5 ? 'čakajúce pozvánky' : 'čakajúcich pozvánok') }}
            na spracovanie
          </p>
          <p class="text-xs text-amber-700">Kliknite pre zobrazenie a spracovanie pozvánok</p>
        </div>
        <svg class="w-5 h-5 shrink-0 text-amber-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
        </svg>
      </button>

      <div class="flex justify-between items-center mb-6">
        <h2 class="text-2xl font-bold text-foreground">Objednávkové cykly</h2>
        <Button @click="openNewCycleModal()">
          + Nový cyklus
        </Button>
      </div>

      <Alert v-if="error" variant="destructive" class="mb-4">
        <AlertDescription>{{ error }}</AlertDescription>
      </Alert>

      <div v-if="loading" class="text-center py-12 text-muted-foreground">
        Načítavam...
      </div>

      <div v-else-if="cycles.length === 0" class="text-center py-12">
        <p class="text-muted-foreground mb-4">Zatiaľ žiadne objednávkové cykly</p>
        <Button @click="openNewCycleModal()">
          Vytvoriť prvý cyklus
        </Button>
      </div>

      <div v-else>
        <div class="grid gap-4">
          <Card
            v-for="cycle in activeCycles"
            :key="cycle.id"
            class="hover:shadow-md transition-shadow cursor-pointer"
            @click="router.push(`/admin/cycle/${cycle.id}`)"
          >
            <CardContent class="p-6">
              <div class="flex justify-between items-start gap-3">
                <div class="min-w-0 flex-1">
                  <h3 class="text-lg font-semibold text-foreground">{{ cycle.name }}</h3>
                  <p class="text-sm text-muted-foreground mt-1">
                    {{ cycle.orders_count }} objednávok
                  </p>
                  <div
                    v-if="cycle.type === 'coffee' && cycle.roastery_breakdown && cycle.roastery_breakdown.length > 0"
                    class="mt-2 space-y-0.5 text-sm"
                  >
                    <div
                      v-for="r in cycle.roastery_breakdown"
                      :key="r.name"
                      class="flex flex-wrap items-baseline gap-x-3 whitespace-nowrap"
                    >
                      <span class="text-muted-foreground truncate">{{ r.name }}</span>
                      <span class="tabular-nums ml-auto">{{ r.total_kg.toFixed(1) }} kg</span>
                      <span class="tabular-nums">{{ r.total_value.toFixed(2) }} €</span>
                      <span
                        v-if="r.margins && r.margins.length"
                        data-testid="roastery-margin"
                        class="tabular-nums text-emerald-700 basis-full text-right sm:basis-auto sm:w-64"
                      >
                        marža
                        <template v-for="(m, i) in r.margins" :key="i">
                          <span v-if="i > 0" class="text-muted-foreground"> / </span>
                          <span :class="m.reached ? 'font-semibold' : ''"><template v-if="m.label">{{ m.label }}: </template>{{ m.amount.toFixed(2) }} €</span>
                        </template>
                      </span>
                    </div>
                  </div>
                </div>
                <div class="flex flex-col sm:flex-row sm:items-center items-end gap-2 shrink-0">
                  <Badge v-if="cycle.unpaid_count > 0" variant="outline" class="border-red-400 text-red-600 bg-red-50">
                    {{ cycle.unpaid_count }} nezaplatených
                  </Badge>
                  <Badge v-if="cycle.type === 'bakery'" variant="outline" class="border-orange-400 text-orange-600 bg-orange-50">
                    Pekáreň
                  </Badge>
                  <Badge :variant="getStatusVariant(cycle.status)">
                    {{ getStatusText(cycle.status) }}
                  </Badge>
                  <Button
                    variant="ghost"
                    size="icon"
                    @click.stop="confirmDeleteCycle(cycle)"
                    class="text-destructive hover:text-destructive hover:bg-destructive/10"
                  >
                    <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                    </svg>
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>
        </div>

        <div v-if="archivedCycles.length > 0" class="mt-6">
          <button
            @click="showArchive = !showArchive"
            class="flex items-center gap-2 w-full text-left py-2 text-muted-foreground hover:text-foreground transition-colors"
          >
            <svg
              class="w-4 h-4 transition-transform"
              :class="showArchive ? 'rotate-90' : ''"
              fill="none" stroke="currentColor" viewBox="0 0 24 24"
            >
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
            </svg>
            <span class="text-sm font-medium">Archív ({{ archivedCycles.length }})</span>
          </button>

          <div v-if="showArchive" class="grid gap-4 mt-3">
            <Card
              v-for="cycle in archivedCycles"
              :key="cycle.id"
              class="hover:shadow-md transition-shadow cursor-pointer opacity-75"
              @click="router.push(`/admin/cycle/${cycle.id}`)"
            >
              <CardContent class="p-6">
                <div class="flex justify-between items-start gap-3">
                  <div class="min-w-0 flex-1">
                    <h3 class="text-lg font-semibold text-foreground">{{ cycle.name }}</h3>
                    <p class="text-sm text-muted-foreground mt-1">
                      {{ cycle.orders_count }} objednávok
                    </p>
                    <div
                      v-if="cycle.type === 'coffee' && cycle.roastery_breakdown && cycle.roastery_breakdown.length > 0"
                      class="mt-2 space-y-0.5 text-sm"
                    >
                      <div
                        v-for="r in cycle.roastery_breakdown"
                        :key="r.name"
                        class="flex flex-wrap items-baseline gap-x-3 whitespace-nowrap"
                      >
                        <span class="text-muted-foreground truncate">{{ r.name }}</span>
                        <span class="tabular-nums ml-auto">{{ r.total_kg.toFixed(1) }} kg</span>
                        <span class="tabular-nums">{{ r.total_value.toFixed(2) }} €</span>
                        <span
                          v-if="r.margins && r.margins.length"
                          data-testid="roastery-margin"
                          class="tabular-nums text-emerald-700 basis-full text-right sm:basis-auto sm:w-64"
                        >
                          marža
                          <template v-for="(m, i) in r.margins" :key="i">
                            <span v-if="i > 0" class="text-muted-foreground"> / </span>
                            <span :class="m.reached ? 'font-semibold' : ''"><template v-if="m.label">{{ m.label }}: </template>{{ m.amount.toFixed(2) }} €</span>
                          </template>
                        </span>
                      </div>
                    </div>
                  </div>
                  <div class="flex flex-col sm:flex-row sm:items-center items-end gap-2 shrink-0">
                    <Badge v-if="cycle.unpaid_count > 0" variant="outline" class="border-red-400 text-red-600 bg-red-50">
                      {{ cycle.unpaid_count }} nezaplatených
                    </Badge>
                    <Badge v-if="cycle.type === 'bakery'" variant="outline" class="border-orange-400 text-orange-600 bg-orange-50">
                      Pekáreň
                    </Badge>
                    <Badge :variant="getStatusVariant(cycle.status)">
                      {{ getStatusText(cycle.status) }}
                    </Badge>
                    <Button
                      variant="ghost"
                      size="icon"
                      @click.stop="confirmDeleteCycle(cycle)"
                      class="text-destructive hover:text-destructive hover:bg-destructive/10"
                    >
                      <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </main>

    <!-- New Cycle Modal -->
    <Dialog :open="showNewCycleModal" @update:open="showNewCycleModal = $event">
      <!-- Desktop sizing (PM 2026-08-23): the default max-w-lg + max-h-48 picker
           showed 5 of 40 catalog products. Widened progressively (2xl on small
           laptops, 4xl from lg up — 4K and the MBP 14" both land there) and the
           whole dialog is viewport-capped so it can never exceed the window. -->
      <DialogContent class="max-w-lg sm:max-w-2xl lg:max-w-4xl xl:max-w-5xl 2xl:max-w-6xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Nový objednávkový cyklus</DialogTitle>
        </DialogHeader>
        <div class="space-y-4 py-4">
          <div class="space-y-2">
            <Label for="cycleName">Názov</Label>
            <Input
              id="cycleName"
              v-model="newCycleName"
              placeholder="napr. Január 2026"
              @keyup.enter="createCycle"
            />
          </div>
          <div class="space-y-2">
            <Label>Typ</Label>
            <div class="flex gap-4">
              <label class="flex items-center gap-2 cursor-pointer">
                <input type="radio" v-model="newCycleType" value="coffee" />
                <span class="text-sm">Káva</span>
              </label>
              <label class="flex items-center gap-2 cursor-pointer">
                <input type="radio" v-model="newCycleType" value="bakery" />
                <span class="text-sm">Pekáreň</span>
              </label>
            </div>
          </div>
          <div class="space-y-2">
            <Label>Stav</Label>
            <div class="flex gap-4">
              <label class="flex items-center gap-2 cursor-pointer">
                <input type="radio" v-model="newCycleStatus" value="open" />
                <span class="text-sm">Otvorený</span>
              </label>
              <label class="flex items-center gap-2 cursor-pointer">
                <input type="radio" v-model="newCycleStatus" value="planned" />
                <span class="text-sm">Plánovaný</span>
              </label>
            </div>
          </div>
          <div v-if="newCycleStatus === 'planned'" class="space-y-2">
            <Label>Plán objednávky</Label>
            <textarea
              v-model="newCyclePlanNote"
              placeholder="napr. 1. - 3. máj objednávanie&#10;4. - 5. máj dodávka&#10;od 6. mája distribúcia"
              rows="4"
              class="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            ></textarea>
          </div>
          <!-- Coffee catalog picker (PC-T8 — 12 §UC-PC-012): available products
               only, none ticked; the admin searches and ticks (PO 2026-09-30). -->
          <div v-if="newCycleType === 'coffee'" class="space-y-2" data-testid="coffee-picker">
            <Label>Produkty z katalógu ({{ selectedCoffeeProductIds.length }} vybraných)</Label>
            <Input
              v-model="coffeeProductSearch"
              placeholder="Hľadať produkt..."
              class="mb-2"
              data-testid="coffee-picker-search"
            />
            <div class="max-h-[38vh] lg:max-h-[50vh] overflow-y-auto border rounded-md p-2 grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-x-6 gap-y-0.5">
              <label
                v-for="cp in filteredCoffeeProducts"
                :key="cp.id"
                class="flex items-center gap-2 p-1.5 rounded hover:bg-muted cursor-pointer"
                data-testid="coffee-picker-row"
              >
                <input
                  type="checkbox"
                  :checked="selectedCoffeeProductIds.includes(cp.id)"
                  @change="toggleCoffeeProduct(cp.id)"
                  class="rounded"
                />
                <span class="text-sm flex-1">{{ cp.name }}</span>
                <Badge v-if="cp.purpose" variant="outline" class="text-xs">
                  {{ cp.purpose }}
                </Badge>
                <span class="text-xs text-muted-foreground">{{ cp.roastery }}</span>
              </label>
              <div v-if="filteredCoffeeProducts.length === 0" class="text-sm text-muted-foreground text-center py-2 lg:col-span-2 2xl:col-span-3">
                Žiadne produkty v katalógu
              </div>
            </div>
          </div>
          <!-- Bakery product picker -->
          <div v-if="newCycleType === 'bakery'" class="space-y-2">
            <Label>Produkty z katalógu ({{ selectedBakeryProductIds.length }} vybraných)</Label>
            <Input
              v-model="bakeryProductSearch"
              placeholder="Hľadať produkt..."
              class="mb-2"
            />
            <div class="max-h-[38vh] lg:max-h-[50vh] overflow-y-auto border rounded-md p-2 grid grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3 gap-x-6 gap-y-0.5">
              <label
                v-for="bp in filteredBakeryProducts"
                :key="bp.id"
                class="flex items-center gap-2 p-1.5 rounded hover:bg-muted cursor-pointer"
              >
                <input
                  type="checkbox"
                  :checked="selectedBakeryProductIds.includes(bp.id)"
                  @change="toggleBakeryProduct(bp.id)"
                  class="rounded"
                />
                <span class="text-sm flex-1">{{ bp.name }}</span>
                <Badge variant="outline" class="text-xs" :class="bp.category === 'sladké' ? 'border-pink-400 text-pink-600' : 'border-amber-400 text-amber-600'">
                  {{ bp.category === 'sladké' ? 'Sladké' : 'Slané' }}
                </Badge>
                <span class="text-xs text-muted-foreground">{{ bp.price.toFixed(2) }} EUR</span>
              </label>
              <div v-if="filteredBakeryProducts.length === 0" class="text-sm text-muted-foreground text-center py-2 lg:col-span-2 2xl:col-span-3">
                Žiadne produkty v katalógu
              </div>
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" @click="showNewCycleModal = false">
            Zrušiť
          </Button>
          <Button @click="createCycle">
            Vytvoriť
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- Delete Cycle Confirmation -->
    <Dialog :open="showDeleteModal" @update:open="showDeleteModal = $event">
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Vymazať cyklus</DialogTitle>
        </DialogHeader>
        <p class="py-4 text-sm text-muted-foreground">
          Naozaj chcete vymazať cyklus <strong class="text-foreground">{{ deletingCycleName }}</strong>? Všetky dáta budú stratené.
        </p>
        <DialogFooter>
          <Button variant="outline" @click="showDeleteModal = false">Zrušiť</Button>
          <Button variant="destructive" @click="deleteCycle">Vymazať</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>
</template>
