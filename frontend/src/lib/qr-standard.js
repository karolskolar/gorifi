// Which payment QR a payer sees (PO 2026-12-09): `'sk'` = Pay by Square (Slovak banks,
// the default) or `'sepa'` = the EPC code foreign banking apps scan.
//
// ONE module-scope ref, so the „Hotovo!" modal and the Platba modal always show the same
// code, and the choice is remembered per browser — a per-viewer convenience only: storage
// may be blocked, and then the default simply comes back.
import { ref } from 'vue'

const KEY = 'gorifi_qr_standard'

function stored() {
  try { return localStorage.getItem(KEY) === 'sepa' ? 'sepa' : 'sk' } catch { return 'sk' }
}

export const qrStandard = ref(stored())

export function setQrStandard(value) {
  qrStandard.value = value === 'sepa' ? 'sepa' : 'sk'
  try { localStorage.setItem(KEY, qrStandard.value) } catch { /* not persisted, still switched */ }
}

export function qrStandardLabel(standard) {
  return standard === 'sepa'
    ? 'SEPA QR (QR kód pre zahraničnú bankovú appku)'
    : 'Pay by Square (QR kód pre bankovú appku)'
}
