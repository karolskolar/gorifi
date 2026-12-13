import { createRouter, createWebHistory } from 'vue-router'
import api from './api'

const routes = [
  // ── The authenticated friend portal: ~~FOUR~~ FIVE routes, ONE view, ONE session ──
  //
  // 18 §UC-PI-001. `FriendPortal.vue` stays the one authenticated shell and
  // `FriendPortalSession.vue` the one session component; `meta.view` is the only
  // thing that differs between these ~~four~~ five entries, and the session reads it
  // to decide WHICH view to render inside the same instance. (Module 22, TC-T3 added
  // the fifth, `/top-kav` → `view: 'top'`, „Top 5 káv" — on exactly the same terms.)
  //
  // ⚠ They are separate ROUTES rather than in-place state (18 resolved conflict 7)
  // so the phone back button returns to the offer instead of leaving the site, and
  // „Ako to funguje" is linkable. They are NOT separate components: a second
  // component would be a second session, and the session boundary
  // (`FriendPortal.vue:136-146`, `:key="sessionSeq"`) is what keeps friend A's data
  // off friend B's screen.
  //
  // ⚠ No auth guard, deliberately. An anonymous visit to any of the ~~four~~ five must show
  // the LOGIN state on the SAME URL (§UC-PI-001 acceptance), so that logging in
  // lands on the view that was asked for; a redirect to `/` would lose it. The real
  // gate is server-side, as everywhere else.
  {
    path: '/',
    name: 'friend-portal',
    component: () => import('./views/FriendPortal.vue'),
    meta: { view: 'shop' }
  },
  {
    path: '/moje-objednavky',
    name: 'friend-history',
    component: () => import('./views/FriendPortal.vue'),
    meta: { view: 'history' }
  },
  {
    path: '/zostatok',
    name: 'friend-balance',
    component: () => import('./views/FriendPortal.vue'),
    meta: { view: 'balance' }
  },
  {
    path: '/ako-to-funguje',
    name: 'friend-explainer',
    component: () => import('./views/FriendPortal.vue'),
    meta: { view: 'explainer' }
  },
  // 22 §UC-TC-001 — „Top 5 káv", the circle's favourite coffees per type. The fifth
  // portal view: same component, same session, no guard (anonymous ⇒ the login state
  // on this URL), exactly like the four above.
  {
    path: '/top-kav',
    name: 'friend-top',
    component: () => import('./views/FriendPortal.vue'),
    meta: { view: 'top' }
  },
  // The cycle DEEP LINK (18 §UC-PI-018) — a standalone screen with its own `.app`
  // root and chrome, NOT one of the ~~four~~ five views above. It keeps working forever:
  // the URL sits in share messages, in mail and in the admin's links.
  {
    path: '/cycle/:cycleId',
    name: 'friend-order',
    component: () => import('./views/FriendOrder.vue')
  },
  // Public guest ordering — no auth guard by design: the URL token is the whole
  // credential (a colleague with the link has no account).
  {
    path: '/g/:token',
    name: 'guest-order',
    component: () => import('./views/GuestOrder.vue')
  },
  // The guest's personal status/edit page — CANONICAL form (14 §UC-GR-003). Public
  // for the same reason as `/g/:token`: the URL token is the whole credential, and
  // `order_token` alone is now a full one (14 §UC-GR-001, D2 — same generator and
  // entropy as the link token, SEC-S2).
  //
  // ⚠ No collision is possible with either neighbour, and it is asserted by
  // NAVIGATION in `guest-order-recovery.spec.js` rather than by reading this file:
  // `/g/:token` is 2 segments, this is 3, the legacy pair is 4. The literal segment
  // `o` can never be a token — `generateGuestToken()` emits 14 chars of the uppercase
  // `CODE_ALPHABET`.
  {
    path: '/g/o/:orderToken',
    name: 'guest-order-status',
    component: () => import('./views/GuestOrderStatus.vue')
  },
  // The LEGACY pair form. Kept registered FOREVER (14 §UC-GR-002): the URL sits in
  // the guests' messages and in `localStorage.gorifi_guest_orders`, and nobody
  // migrates either. The `:token` half is URL carriage only — the view reads just
  // `orderToken`, and after a successful load it `router.replace`s to the canonical
  // route (D7) so anything re-copied from the address bar converges. ⚠ Never on a
  // 404: the dead card is diagnostic and must keep the URL the guest followed.
  {
    path: '/g/:token/o/:orderToken',
    name: 'guest-order-status-legacy',
    component: () => import('./views/GuestOrderStatus.vue')
  },
  {
    path: '/invite/:code',
    name: 'invite-register',
    component: () => import('./views/InviteRegister.vue')
  },
  // Magic-link recovery (09 §UC-ML-005). Public for the same reason as `/g/:token`
  // and `/invite/:code`: the URL token is the whole credential, and this is the path
  // for someone who cannot log in. ⚠ The document GET is side-effect-free — the view
  // spends the token with an explicit POST on mount, because mail scanners and
  // prefetchers follow GET links.
  {
    path: '/magic/:token',
    name: 'magic-login',
    component: () => import('./views/MagicLogin.vue')
  },
  {
    path: '/onboard/:token',
    name: 'onboarding',
    component: () => import('./views/OnboardingPage.vue')
  },
  {
    path: '/admin',
    name: 'admin-login',
    component: () => import('./views/AdminLogin.vue')
  },
  {
    path: '/admin/dashboard',
    name: 'admin-dashboard',
    component: () => import('./views/AdminDashboard.vue')
  },
  {
    path: '/admin/settings',
    name: 'admin-settings',
    component: () => import('./views/AdminSettings.vue')
  },
  // 21 §UC-WA-012 (WA-T7): the WhatsApp bot settings — under `/admin`, so the guard
  // below covers it like every sibling.
  // 21 §UC-WA-009 (WA-T8): the composer — `?cycle=<id>&segment=<key>` deep links from
  // the distribution board („Správy (n vo fronte)“ / „Správa skupine“).
  {
    path: '/admin/whatsapp',
    name: 'admin-whatsapp',
    component: () => import('./views/AdminWhatsApp.vue')
  },
  {
    path: '/admin/whatsapp/settings',
    name: 'admin-whatsapp-settings',
    component: () => import('./views/AdminWhatsAppSettings.vue')
  },
  {
    path: '/admin/vouchers',
    name: 'admin-vouchers',
    component: () => import('./views/AdminVouchers.vue')
  },
  {
    path: '/admin/bakery-products',
    name: 'admin-bakery-products',
    component: () => import('./views/AdminBakeryProducts.vue')
  },
  // Coffee product catalog — module 12 (PC-T7): the "unified import tool in
  // the main menu" (12 §UC-PC-009).
  {
    path: '/admin/catalog',
    name: 'admin-catalog',
    component: () => import('./views/AdminCatalog.vue')
  },
  {
    path: '/admin/analytics/live',
    name: 'analytics-live',
    component: () => import('./views/LiveCycleDashboard.vue')
  },
  {
    path: '/admin/analytics/coffee',
    name: 'analytics-coffee',
    component: () => import('./views/CoffeeAnalytics.vue')
  },
  {
    path: '/admin/analytics/bakery',
    name: 'analytics-bakery',
    component: () => import('./views/BakeryAnalytics.vue')
  },
  {
    path: '/admin/analytics/rewards',
    name: 'analytics-rewards',
    component: () => import('./views/AdminRewardsReport.vue')
  },
  {
    path: '/admin/friend-groups',
    name: 'admin-friend-groups',
    component: () => import('./views/AdminFriendGroups.vue')
  },
  {
    path: '/admin/friends',
    name: 'admin-friends',
    component: () => import('./views/AdminFriends.vue')
  },
  {
    path: '/admin/invitations',
    name: 'admin-invitations',
    component: () => import('./views/AdminInvitations.vue')
  },
  {
    path: '/admin/friends/:id',
    name: 'friend-detail',
    component: () => import('./views/FriendDetail.vue')
  },
  {
    path: '/admin/cycle/:id',
    name: 'cycle-detail',
    component: () => import('./views/CycleDetail.vue')
  },
  {
    path: '/admin/cycle/:id/distribution',
    name: 'distribution',
    component: () => import('./views/Distribution.vue')
  },
  {
    path: '/admin/cycle/:id/labels',
    name: 'cycle-labels',
    component: () => import('./views/AdminCycleLabels.vue')
  },
  {
    path: '/admin/cycle/:id/undelivered',
    name: 'cycle-undelivered',
    component: () => import('./views/AdminUndelivered.vue')
  },
  // Legacy route for backward compatibility
  {
    path: '/order/:cycleId',
    redirect: to => ({ path: `/cycle/${to.params.cycleId}` })
  }
]

const router = createRouter({
  history: createWebHistory(),
  routes
})

// Guard every /admin/* route (except the login page at /admin). Requires a
// valid admin token, verified server-side. This is defence-in-depth: the API
// now enforces admin auth on its own, but the guard stops unauthenticated
// users from loading admin views and gives a clean redirect when a token is
// missing or expired.
router.beforeEach(async (to) => {
  const needsAdmin = to.path.startsWith('/admin') && to.name !== 'admin-login'
  if (!needsAdmin) return true

  const token = typeof localStorage !== 'undefined' && localStorage.getItem('adminToken')
  if (!token) {
    return { name: 'admin-login' }
  }

  try {
    const result = await api.verify(token)
    if (result && result.valid) return true
  } catch (e) {
    // verify() throws on 401 / network error — treat as unauthenticated
  }

  localStorage.removeItem('adminToken')
  return { name: 'admin-login' }
})

// After a deploy the old hashed chunk files are gone (rsync --delete), so a
// tab loaded before the deploy fails its next lazy route import and the click
// appears dead. Recover by hard-navigating to the target URL — the fresh
// index.html references chunks that exist. sessionStorage guards a loop if
// the target genuinely can't load.
router.onError((error, to) => {
  const msg = String(error?.message || '')
  if (msg.includes('Failed to fetch dynamically imported module') || msg.includes('Importing a module script failed')) {
    const key = `chunk-reload:${to.fullPath}`
    if (!sessionStorage.getItem(key)) {
      sessionStorage.setItem(key, '1')
      window.location.assign(to.fullPath)
    }
  }
})

export default router
