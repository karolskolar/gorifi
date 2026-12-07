// The order purpose groups ("Espresso", "Filter", …) are presented in, for the
// screens that need the list but do not own it.
//
// `CartLineList` groups cart/order lines by purpose and takes a preferred order so a
// cart cannot list its groups in a different order from the category strip above it.
// `FriendOrder.vue` already has that list as `availablePurposes` and passes it
// straight through; the two GUEST screens do not — there, the list is computed inside
// `GuestProductGrid.vue`, which never exposes it — so they build it here instead of
// growing a fourth copy of the rule.
//
// ⚠ Deliberately NOT wired into `FriendOrder.vue`'s or `GuestProductGrid.vue`'s own
// `availablePurposes`, even though the rule is the same. Those two feed a LOOKUP —
// `groupedProducts[activeTab]` — whose keys come from `product.purpose || 'Ostatne'`
// (no diacritic, in both), while every other site in the app falls back to 'Ostatné'.
// Routing the strip through a helper that normalises differently would make a
// purposeless product's tab select an empty group, i.e. silently hide product. Here
// the fallback only affects the ORDER of line groups, and `CartLineList` appends any
// purpose it was not given rather than dropping it, so a mismatch costs nothing.
// PC-T12: capsules rank under BOTH spellings — the sheet writes 'Nespresso'
// where the app's original list said 'Kapsule', so capsule products were
// falling into "others". Brew Bags joined as a first-class purpose the same
// day (the 8 × 12 g brew-bag variant).
const PREFERRED = ['Espresso', 'Filter', 'Filter Special', 'Kapsule', 'Nespresso', 'Brew Bags']

// `products` is any array of rows carrying `purpose`. Unknown purposes keep their
// first-appearance order and are APPENDED, never dropped — a purpose the roastery
// invents tomorrow must still show up, just after the ones we know.
// PO 2026-12-07: „Filter Special" sits right after „Filter" — at the end of the strip
// it was off-screen on a phone. THREE copies of this order: here, `FriendOrder.vue`
// and `GuestProductGrid.vue` `availablePurposes` (see the ⚠ above for why).
export function purposeOrder(products) {
  const seen = []
  for (const product of products || []) {
    const purpose = product?.purpose || 'Ostatné'
    if (!seen.includes(purpose)) seen.push(purpose)
  }
  return [
    ...PREFERRED.filter((p) => seen.includes(p)),
    ...seen.filter((p) => !PREFERRED.includes(p)),
  ]
}
