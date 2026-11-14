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
 * Module 22 (22 §UC-TC-001 item 2): the „Nové" badge on the drawer's „Top 5 káv" row.
 * `true` — the feature is new. A „new" badge has no natural end, so retiring it is ONE
 * flip of this value (no date logic, no per-friend „seen" state). The badge renders in
 * the accent tone (`.badge.acc`), never `danger`/`ok`: it is not a money badge.
 */
export const TOP_COFFEES_NEW_BADGE = true

/**
 * Module 23 (23 §UC-MS-001 item 2): the „Nové" badge on the drawer's „Moje objednávky"
 * row, which now also holds „Moje kávy" and „V čase". Same rule as the flag above: on
 * while the feature is new, retired by ONE flip of this value, accent tone only.
 */
export const MY_STATS_NEW_BADGE = true
