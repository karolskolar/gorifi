<script setup>
// The „which bank?" switch under a payment QR (PO 2026-12-09) — ONE home, mounted by
// `PaymentModal.vue` and `FriendOrder.vue`'s „Hotovo!" modal. It only flips
// `lib/qr-standard.js`; each caller regenerates its own code off that ref.
import { qrStandard, setQrStandard } from '@/lib/qr-standard'

const OPTIONS = [
  { value: 'sk', label: 'Slovenská banka' },
  { value: 'sepa', label: 'Zahraničná banka (SEPA)' },
]
</script>

<template>
  <div class="qr-standard" data-testid="qr-standard" role="group" aria-label="Typ QR kódu">
    <button
      v-for="o in OPTIONS"
      :key="o.value"
      type="button"
      :data-testid="`qr-standard-${o.value}`"
      :aria-pressed="qrStandard === o.value ? 'true' : 'false'"
      :class="{ on: qrStandard === o.value }"
      @click="setQrStandard(o.value)"
    >{{ o.label }}</button>
  </div>
</template>

<style scoped>
.qr-standard {
  display: inline-flex;
  margin-top: 12px;
  border: 2px solid var(--nb-ink, #0a0a0a);
  border-radius: 10px;
  overflow: hidden;
}
.qr-standard button {
  font: inherit;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.2;
  padding: 8px 10px;
  background: #fff;
  color: var(--nb-ink, #0a0a0a);
  border: 0;
  cursor: pointer;
}
.qr-standard button + button { border-left: 2px solid var(--nb-ink, #0a0a0a); }
.qr-standard button.on { background: var(--nb-ink, #0a0a0a); color: #fff; }
</style>
