// The frontend's product switches, as the e2e suite reads them — ONE value, the
// app's own (`frontend/src/lib/features.js`), never a second copy typed here.
//
// Read as TEXT, synchronously, so a spec can gate a `describe` at collection time.
// Without the source tree (a remote-target run) the parked default is assumed —
// that is what every deployed build carries until the PO flips it.
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const FEATURES = fileURLToPath(new URL('../../frontend/src/lib/features.js', import.meta.url))

function flag(name, fallback) {
  if (!existsSync(FEATURES)) return fallback
  const m = readFileSync(FEATURES, 'utf8').match(new RegExp(`export const ${name} = (true|false)`))
  if (!m) throw new Error(`helpers/features.js: ${name} not found in frontend/src/lib/features.js`)
  return m[1] === 'true'
}

/** Module 19's standing guest link on the friend surface (PO 2026-09-29: parked). */
export const STANDING_GUEST_LINK = flag('STANDING_GUEST_LINK', false)

/** Module 19's pre-open waitlist form on the guest page (PO 2026-09-29: parked). */
export const GUEST_WAITLIST = flag('GUEST_WAITLIST', false)

export const WAITLIST_PARKED = 'guest waitlist form parked (frontend/src/lib/features.js, PO 2026-09-29)'

export const STANDING_PARKED = 'standing guest link parked (frontend/src/lib/features.js, PO 2026-09-29)'

/** 18 §UC-PI-015's profile-modal auto-open after a login (PO 2026-10-07: parked). */
export const PROFILE_AUTO_OPEN = flag('PROFILE_AUTO_OPEN', false)

export const PROFILE_AUTO_OPEN_PARKED = 'profile modal auto-open parked (frontend/src/lib/features.js, PO 2026-10-07)'

/**
 * The last day of the drawer's two „Nové" badges (PO 2026-11-15: „Po 3.12. vypni") —
 * the app's own `NEW_BADGES_LAST_DAY`, read as text like the flags above.
 */
export const NEW_BADGES_LAST_DAY = (() => {
  if (!existsSync(FEATURES)) return '2026-12-03'
  const m = readFileSync(FEATURES, 'utf8').match(/export const NEW_BADGES_LAST_DAY = '(\d{4}-\d{2}-\d{2})'/)
  if (!m) throw new Error('helpers/features.js: NEW_BADGES_LAST_DAY not found in frontend/src/lib/features.js')
  return m[1]
})()

/**
 * The app's `newBadgesLive()` on THIS machine's clock — the browser under test runs on
 * the same one. Pinned EQUAL to the lib's own function in `portal-menu.spec.js`.
 */
const newBadgesLive = (() => {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` <= NEW_BADGES_LAST_DAY
})()

/** Module 22's „Nové" badge on the drawer's „Top 5 káv" row (on through `NEW_BADGES_LAST_DAY`). */
export const TOP_COFFEES_NEW_BADGE = newBadgesLive

/** Module 23's „Nové" badge on the drawer's „Moje objednávky" row (on through `NEW_BADGES_LAST_DAY`). */
export const MY_STATS_NEW_BADGE = newBadgesLive
