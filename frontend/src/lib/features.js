// Product switches — one home for features the PO has parked but not removed.
//
// ⚠ DEPENDENCY-FREE PLAIN ESM, so a Playwright spec can `import()` it and skip the
// tests of a parked feature off THE SAME value the app reads (never a second copy).

/**
 * Module 19's STANDING guest link („Stály odkaz pre kolegov") on the FRIEND surface.
 *
 * `false` — PO 2026-09-29: parked until module 21's WhatsApp notifications ship,
 * because the standing link's pre-open waitlist promises a WhatsApp message nobody
 * sends yet. While it is off:
 *   · `GuestShareDialog.vue` renders only the per-cycle section, never READS
 *     `GET /guest-links/standing` (that read MINTS the token lazily), and its
 *     „Zdieľať odkaz" shares the per-cycle URL;
 *   · the drawer's „Zdieľať s kolegami" row is back to `state === 'open'` only
 *     (on locked/closed the dialog would have nothing left to show).
 * The backend routes, the admin FriendDetail card and existing standing tokens are
 * untouched — a URL already handed out keeps working.
 */
export const STANDING_GUEST_LINK = false

/**
 * Module 19's pre-open WAITLIST FORM on the guest page („Daj mi vedieť" + the WhatsApp
 * consent). `false` — PO 2026-09-29, same reason as above: it promises a WhatsApp
 * message module 21 does not send yet. It is still reachable without the standing
 * link: a per-cycle link opened after its round closed lands on the stale pre-open
 * page. While it is off, `GuestOrder.vue` renders neither the form nor the „Dáme
 * vedieť" success banner; the rest of the pre-open page (hero, steps, next-round
 * sentence, preview) stays. The public signup route is untouched.
 */
export const GUEST_WAITLIST = false

/**
 * 18 §UC-PI-015's AUTO-OPEN of the profile modal after a LOGIN by a friend with no
 * stored phone (PI-T10, PO 2026-09-19). `false` — PO 2026-10-07: „Aj keď som
 * nedoplnil všetky [údaje], nezobrazujme naďalej modal ako default po prihlásení."
 * While it is off, `FriendPortalSession.vue` never arms `profileAutoOpenArmed`, so the
 * modal opens only from the drawer. The trigger, its derived term list and its source
 * pins stay in place (flip this to restore it); the `Mobil *` requirement on SAVE and
 * the route's 400 are untouched.
 */
export const PROFILE_AUTO_OPEN = false

/**
 * The LAST day the drawer's two „Nové" badges show (PO 2026-11-15: „Po 3.12. vypni").
 * ISO `YYYY-MM-DD`; the badges are on through this day and gone from the next one, with
 * no deploy on the day. Moving the end = editing this ONE line; a date already in the
 * past is „off". Still no per-friend „seen" state.
 */
export const NEW_BADGES_LAST_DAY = '2026-12-03'

/**
 * Are the „Nové" badges still on? Compared as calendar DAYS in the viewer's own clock —
 * two ISO day strings, so no timezone arithmetic and no `Date` parsing of the constant.
 */
export function newBadgesLive(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  return today <= NEW_BADGES_LAST_DAY
}

/**
 * Module 22 (22 §UC-TC-001 item 2): the „Nové" badge on the drawer's „Top 5 káv" row.
 * On while the feature is new — ~~`true`, retired by ONE flip (no date logic)~~ through
 * `NEW_BADGES_LAST_DAY`, read once when the app loads. The badge renders in the accent
 * tone (`.badge.acc`), never `danger`/`ok`: it is not a money badge.
 */
export const TOP_COFFEES_NEW_BADGE = newBadgesLive()

/**
 * Module 23 (23 §UC-MS-001 item 2): the „Nové" badge on the drawer's „Moje objednávky"
 * row, which now also holds „Moje kávy" and „V čase". Same rule and the same last day
 * as the flag above, accent tone only.
 */
export const MY_STATS_NEW_BADGE = newBadgesLive()
