import { Router } from 'express';
import { nanoid } from 'nanoid';
import db, { generateUid, generateInviteCode } from '../db/schema.js';
import { validateFriendAuth, requireFriendOwner, createFriendSession, setSessionCookie, clearSessionCookie, readSessionCookie, presentedSessionExpiry, presentedSessionVia, invalidateFriendSessions, invalidateLoginTokens, getAuthMode, validateUsername, isUsernameTaken, hashPassword, comparePassword } from '../middleware/friend-auth.js';
import { requireAdmin } from '../middleware/admin-auth.js';
import { authLimiter } from '../middleware/rate-limit.js';
import { getPlaceholderCycleId } from '../helpers/friend-create.js';
import { bindValue } from '../helpers/bind-value.js';
import { roundMoney } from '../helpers/pricing.js';
import { balancePaymentBlock } from '../helpers/payment.js';
// WA-T1 (21 §UC-WA-002): `phone_e164` is DERIVED at every phone writer in this file
// (admin POST /, admin PATCH /:id, friend PATCH /:id/profile) — never computed here.
import { toE164 } from '../helpers/phone.js';
import { parseCupGrams } from '../helpers/my-stats.js';
// 19 §UC-GL-001 + PO 2026-09-19 — the admin half of the STANDING guest link. The same
// payload composers the host routes in guest-links.js use: one helper, two guards.
import { standingPayload, regeneratedPayload, sendStanding } from '../helpers/standing-link.js';
// 10 §UC-GA-002. Imported here (rather than only where tokens are verified) so the
// module's ONE boot line prints at server start — it is the only audit signal that the
// `GOOGLE_AUTH_TEST_MODE` seam is off in production.
import { getGoogleClientId, requireGoogleAuthConfigured, verifyGoogleIdToken } from '../helpers/google-auth.js';

const router = Router();

// Remove credential material from a friend row before returning it to any
// client. access_token is a live auth credential; password_hash enables
// offline cracking; invite_code is a shareable secret. None are consumed by
// the frontend from these endpoints. Mutates and returns the object.
// This function stays the ONE home for friend response stripping (11 §UC-FC-005).
function sanitizeFriend(friend) {
  if (!friend) return friend;
  // Google state, derived BEFORE the strip (11 §UC-FC-005). On a pre-module-10 DB
  // the `google_sub` column does not exist, so `friend.google_sub` is undefined ⇒
  // `googleLinked: false` — same code path, no feature flag, no error (the graceful
  // rule UC-FC-002 renders from). `google_email` (display-only) passes through
  // untouched when it exists.
  friend.googleLinked = !!friend.google_sub;
  delete friend.password_hash;
  delete friend.access_token;
  delete friend.invite_code;
  // ⚠ Module 10 seam: the raw Google subject is an identity key, never display
  // data — it never leaves the server. This was a no-op delete when FC-T1 shipped,
  // but GA-T1 has since added `friends.google_sub`, so it now strips a REAL value
  // off every row this function touches (FUP-T17). Module 10's own login/link
  // endpoints INHERIT this strip rule (11 §UC-FC-005 ships it first); it is
  // load-bearing, not dead code.
  delete friend.google_sub;
  // ⚠ 19 §UC-GL-001 (GL-T1): the host's STANDING guest-link token. It is a bearer
  // credential of the public guest surface — whoever holds it can order under this
  // host's name — so it is `invite_code`'s class exactly, and stripped here for the
  // same reason: every `SELECT *` route below would otherwise publish it (the friend's
  // own `GET /:id/profile` included, and 19 says the friend's own payloads „do not
  // gain the token"). Like `invite_code` (`invitations.js GET /my-code`) it has
  // DEDICATED publishing routes instead — FOUR, every route that answers
  // `standing.token`: the host's `GET /api/guest-links/standing` and
  // `POST /api/guest-links/standing/regenerate`, and the admin's
  // `GET /api/friends/:id/guest-link/standing` and `POST …/standing/regenerate` below.
  // Both GETs mint lazily — a raw `null` in the admin list would be a „not created
  // yet" state D1 says the link does not have.
  // (19's „`sanitizeFriend` needs no change" is superseded by this line: its premise —
  // „not a login credential" — is true, but this function also strips `invite_code`,
  // which is not one either. Credential of ANY surface is the rule it applies.)
  delete friend.guest_link_token;
  return friend;
}

// ── UC-FC-004: type guards + length bounds for the ADMIN write routes ─────────
// (POST / and PATCH /:id — plus, since UC-FC-009, the CONTACT half [phone/email]
// of the friend-owned PATCH /:id/profile, which otherwise keeps module 03's own
// copy/behaviour for name/packeta_address.)
//
// ⚠ LOCAL constants, deliberately NOT imported: guest.js's `validateIdentity` is
// module-private and pinned to the GSO-T3 money path, and invitations.js's
// `registerString` documents the same convention for its own public form. One
// convention (120/32/160), three local copies, zero shared code paths across the
// money / public / admin surfaces. FC-T2's modal `maxlength` attributes mirror
// these numbers (the GSO-T3 mirror convention).
const MAX_NAME_LENGTH = 120;
const MAX_PHONE_LENGTH = 32;
const MAX_EMAIL_LENGTH = 160;
// The admin note (`display_name`) had no precedent bound; 200 matches the modal's
// practical size (11 §UC-FC-004).
const MAX_NOTE_LENGTH = 200;
// 18 §UC-PI-015 / PO 2026-09-19 — `friends.packeta_address`'s first bound. It is NOT
// a member of `ADMIN_FRIEND_FIELDS` below, because no admin route writes the column:
// its one writer in `backend/src` is `PATCH /:id/profile`, which enforces this there.
const MAX_PACKETA_ADDRESS_LENGTH = 160;

// Trimmed string; `undefined` when the field is absent; `''` when the field is an
// explicit `null` — the shipped admin UI clears a field by sending `null`
// (AdminFriends.vue's `trim() || null`), and `''` flows through the routes'
// existing `value || null` normalisation and writes NULL, preserving the old
// null-clears-it behaviour verbatim (§UC-FC-004 — the type-guard list deliberately
// excludes `null`). Returns `null` when present but not a string — the caller 400s
// with a `field` marker instead of throwing inside the handler (the recorded
// `POST {email: 123}` → 500: a number has no `.trim()`). Strict on purpose (the
// UC-IA-003 precedent): no number/boolean coercion — the only writer is our own
// admin form, which always sends strings or null.
function adminString(value) {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value === 'string') return value.trim();
  return null;
}

// The admin-writable fields with their Slovak type-guard label and length bound.
const ADMIN_FRIEND_FIELDS = [
  ['name', 'meno a priezvisko', MAX_NAME_LENGTH, `Meno a priezvisko je príliš dlhé (najviac ${MAX_NAME_LENGTH} znakov)`],
  ['display_name', 'poznámka', MAX_NOTE_LENGTH, `Poznámka je príliš dlhá (najviac ${MAX_NOTE_LENGTH} znakov)`],
  ['phone', 'telefón', MAX_PHONE_LENGTH, `Telefónne číslo je príliš dlhé (najviac ${MAX_PHONE_LENGTH} znakov)`],
  ['email', 'e-mail', MAX_EMAIL_LENGTH, `E-mail je príliš dlhý (najviac ${MAX_EMAIL_LENGTH} znakov)`],
];

// Validates + normalises the admin-writable fields of a POST/PATCH body.
// Returns `{ error, field }` on the first violation, else `{ values }` where each
// key is `undefined` when absent from the body, otherwise the trimmed string
// (possibly '' — the per-route required/empty rules stay with the caller).
// Email keeps the deliberate `includes('@')` leniency (accepted decision — real
// deliverability surfaces via module 08's send outcomes, not input validation);
// phone gets NO format validation, length only.
//
// `only` (UC-FC-009): an optional field-name subset. The friend-owned
// PATCH /:id/profile validates ONLY phone/email through here so the Slovak
// messages and `field` markers cannot drift from the admin routes' — name and
// packeta_address on that route keep module 03's own rules (pinned message).
function validateAdminFriendFields(body, only = null) {
  const values = {};
  for (const [field, label, max, tooLong] of ADMIN_FRIEND_FIELDS) {
    if (only && !only.includes(field)) continue;
    const value = adminString(body[field]);
    if (value === null) {
      return { error: `Neplatný formát údajov (${label})`, field };
    }
    if (value !== undefined && value.length > max) {
      return { error: tooLong, field };
    }
    values[field] = value;
  }
  if (values.email && !values.email.includes('@')) {
    return { error: 'Neplatný email', field: 'email' };
  }
  return { values };
}

// ── 21 §UC-WA-003 (WA-T1): `whatsapp_opt_in`, a STRICT boolean on the two PATCHes ──
// `true`/`false`/`1`/`0` and NOTHING else — not `'1'`, not `'yes'`, not `null`, not
// `[1]` (the unbindable-body rule: a shape that is not one of the four is a 400 with a
// `field` marker, never a coercion and never a 500). Absent key ⇒ `undefined` ⇒ the
// column is untouched. Returns `{ error, field }` or `{ value: 0 | 1 | undefined }`.
// Shared by the friend `PATCH /:id/profile` and the admin `PATCH /:id` so the two
// cannot disagree on what a consent value is. (`POST /` takes no body value: the PO
// fixed it at 1, and approve/onboarding write 0 — see schema.js.)
const WHATSAPP_OPT_IN_ERROR = { error: 'Neplatný formát údajov (súhlas so správami cez WhatsApp)', field: 'whatsapp_opt_in' };
function parseWhatsappOptIn(body) {
  if (!body || typeof body !== 'object' || !Object.prototype.hasOwnProperty.call(body, 'whatsapp_opt_in')) {
    return { value: undefined };
  }
  const raw = body.whatsapp_opt_in;
  if (raw === true || raw === 1) return { value: 1 };
  if (raw === false || raw === 0) return { value: 0 };
  return { ...WHATSAPP_OPT_IN_ERROR };
}

// GET /friends/auth-mode - Public endpoint to get current auth mode
//
// ⚠ PUBLIC AND UNAUTHENTICATED. Everything added here is published to the world, so
// this handler stays a two-field literal — never a row, never a spread.
//
// `googleClientId` (10 §UC-GA-002, resolved decision #4): the Google OAuth client id is
// SERVED config, not a Vite build-time var — `deploy.sh` builds the frontend locally, so
// a `VITE_*` var would live on the operator's machine and fork the staging/prod
// artifacts. It is public by construction (the browser sends it to Google in the GIS
// flow) and NO CLIENT SECRET EXISTS in this flow, so there is nothing here to leak.
// ⚠ `null` — not absent, not `''` — is the "feature is off" value every frontend Google
// control keys on, so the key must always be present.
router.get('/auth-mode', (req, res) => {
  res.json({ authMode: getAuthMode(), googleClientId: getGoogleClientId() });
});

// POST /friends/auth - Authentication for friends (shared password or personal credentials)
router.post('/auth', authLimiter, (req, res) => {
  const { password, friendId, username } = req.body;
  const authMode = getAuthMode();

  // Personal login: username + password
  if (username) {
    // ⚠ FUP-T12 — the reported site, and the only `.toLowerCase()` on a body field in
    // this file that is NOT already covered by `validateUsername`'s type guard (the
    // other four sit behind it, which is why they are latent). A non-string reached
    // `username.toLowerCase()` and threw a TypeError ⇒ 500 plus a full stack in the
    // log, on a PUBLIC unauthenticated route: 677 bytes per request, i.e. exactly the
    // free remote log-flood the FUP-T3/FUP-T7 rule exists to prevent.
    //
    // ⚠ 401 WITH THIS ROUTE'S EXISTING MESSAGE, not a 400 and not a new sentence.
    // FUP-T11 REMOVED a username-existence oracle from this very endpoint; a distinct
    // status or wording for "your username was not a string" would put a new one back.
    // The reply is byte-identical to the unknown-username 401 three lines below.
    //
    // ⚠ AND IT MUST SIT INSIDE THE BRANCH. `if (username)` is the branch SELECTOR —
    // rewriting it as `typeof username === 'string'` would send a non-string down the
    // SHARED-PASSWORD path instead, so `{username: 123, password: <shared password>}`
    // would authenticate. Falsy values must keep falling through; non-strings must not.
    if (typeof username !== 'string') {
      return res.status(401).json({ error: 'Nesprávne prihlasovacie údaje' });
    }
    const friend = db.prepare('SELECT * FROM friends WHERE username = ? AND active = 1').get(username.toLowerCase());
    if (!friend || !friend.password_hash) {
      return res.status(401).json({ error: 'Nesprávne prihlasovacie údaje' });
    }

    if (!comparePassword(password, friend.password_hash)) {
      return res.status(401).json({ error: 'Nesprávne prihlasovacie údaje' });
    }

    // Remember-me (09 §UC-ML-002): 60 days on an explicit opt-in, 24 h otherwise.
    // ⚠ `=== true`, never a truthy check — the string "false" must not buy 60 days.
    const session = createFriendSession(friend.id, { remember: req.body.remember === true });
    setSessionCookie(res, session); // 2026-10-07 — the ITP-proof backup copy
    // ⚠ 18 §UC-PI-013 (PI-T9) — `explainer_seen_at` rides the FRIEND OBJECT of every
    // LOGIN response, and only of a login. FOUR sites, named so a grep for one finds
    // the set: this branch, the shared-password branch below, `/auth/google`, and
    // `magic-link.js`'s redeem. `orders.js:156/308/326/476` carry a `friend: {}` too
    // and are ORDER payloads, not logins — they stay as they are.
    //
    // ⚠ A SESSION RESTORE IS NOT A LOGIN, and this is where that distinction is
    // cheapest to state: the restore path has no friend payload at all (it probes with
    // `GET /friends/cycles`), so the client cannot accidentally open the gate on a
    // reload. `GET /friends/:id/profile` DOES publish the column (`SELECT *` +
    // `sanitizeFriend`, which strips credentials only), and that is fine — it is the
    // fire-and-forget hydrate, which `FriendPortal.vue` never reads the flag from.
    //
    // ⚠ `?? null`, not a bare read: on a backend whose migration has not run the
    // column is `undefined` and `JSON.stringify` would DROP the key entirely, so the
    // client's `=== null` test would see `undefined` and decide "not a login response"
    // — silently correct here, but only by accident. An explicit `null` means "this
    // friend has not acknowledged it", which is exactly what a missing column means.
    return res.json({
      success: true,
      friend: { id: friend.id, name: friend.name, uid: friend.uid, username: friend.username, packeta_address: friend.packeta_address, explainer_seen_at: friend.explainer_seen_at ?? null },
      token: session.token,
      expiresAt: session.expiresAt,
      hasCredentials: true,
      // Forced-change: set when an admin reset this friend's password.
      mustChangePassword: !!friend.must_change_password,
      // ⚠ 10 §UC-GA-003 — ADDITIVE, and they ride on THIS response on purpose.
      // UC-GA-006's post-login link prompt keys on the LOGIN HANDSHAKE, not on an
      // extra request: the prompt has to decide whether to appear before the portal
      // paints, and a second round trip would either delay that or race it. The
      // Google login response below carries the same two fields, so both login
      // paths hand the frontend the same state.
      //
      // ⚠ `google_sub` itself is NEVER published (§UC-GA-003, inheriting 11
      // §UC-FC-005's rule). These are DERIVED booleans, which is why they can be —
      // `googleLinked` says a link exists, never which account it is.
      googleLinked: !!friend.google_sub,
      googlePromptDismissed: !!friend.google_prompt_dismissed
    });
  }

  // Shared password login: password + friendId
  if (authMode === 'modern') {
    return res.status(401).json({ error: 'Spoločné heslo nie je povolené. Prihláste sa menom a heslom.' });
  }

  const setting = db.prepare("SELECT value FROM settings WHERE key = 'friends_password'").get();
  if (!setting || !setting.value) {
    return res.status(400).json({ error: 'Heslo pre priateľov nie je nastavené' });
  }

  if (password !== setting.value) {
    return res.status(401).json({ error: 'Nesprávne heslo' });
  }

  // ⚠ FUP-T15 — PUBLIC (the shared password is the only credential), and `friendId`
  // went straight into this bind: `{"friendId":{}}` was a 500 plus ~770 bytes of
  // stack per request.
  //
  // ⚠ THE TRUTHINESS TEST STAYS ON THE RAW VALUE, deliberately. `bindValue` maps an
  // unbindable value to `undefined`, and gating on THAT would make a present-but-
  // malformed friendId fall out of this branch entirely and answer the bare
  // `{ success: true }` below — a 200 for a login that resolved nobody. Present but
  // unbindable must still ENTER here and be refused as an unknown friend, which is
  // exactly what an unresolvable id has always got.
  if (friendId) {
    const friend = db.prepare('SELECT * FROM friends WHERE id = ? AND active = 1').get(bindValue(friendId));
    if (!friend) {
      return res.status(404).json({ error: 'Priateľ nebol nájdený alebo je neaktívny' });
    }

    // Same remember-me contract as the personal branch above — the legacy
    // shared-password login mints a per-friend session too, so it must honour
    // the opt-in identically (09 §UC-ML-002 mint-site inventory item 1).
    const session = createFriendSession(friend.id, { remember: req.body.remember === true });
    setSessionCookie(res, session); // 2026-10-07 — the ITP-proof backup copy
    return res.json({
      success: true,
      // 18 §UC-PI-013 — login payload 2 of 4 (`explainer_seen_at`); the personal
      // branch above carries the whole argument. Legacy shared-password logins open the
      // gate too: the friend is a real person, and the mode is a deployment setting.
      friend: { id: friend.id, name: friend.name, uid: friend.uid, username: friend.username, packeta_address: friend.packeta_address, explainer_seen_at: friend.explainer_seen_at ?? null },
      token: session.token,
      expiresAt: session.expiresAt,
      hasCredentials: !!friend.password_hash,
      // Forced-change: set when an admin reset this friend's password. In the
      // shared-password window the frontend routes this to "set your own login".
      mustChangePassword: !!friend.must_change_password
    });
  }

  res.json({ success: true });
});

// POST /friends/auth/google - Google sign-in for a friend who has LINKED their
// Google account (10 §UC-GA-003). Public, `authLimiter`.
//
// ⚠ `authLimiter`, NOT a new bucket (§UC-GA-013): this endpoint accepts an ID token
// for verification, i.e. it performs the credential-check step, so forged-token
// probing is credential guessing and belongs in the strict 20/window bucket beside
// `/friends/auth` and `/admin/login`. The four-bucket set and its NAT'd-office
// reasoning are untouched.
//
// ⚠⚠ THE ORDER OF THE FOUR CHECKS BELOW IS NORMATIVE (§UC-GA-003), because each one
// that runs early leaks a fact the one before it was supposed to withhold:
//   1. config    — an unconfigured deployment says "the feature is off" and stops.
//   2. auth mode — a legacy deployment refuses BEFORE verification, so an attacker
//                  cannot use it as a free "is this token valid?" oracle on a
//                  deployment where Google login is switched off.
//   3. verify    — 401 for an invalid token, 503 for a Google outage (never a 401:
//                  an outage must not read as "wrong credentials").
//   4. lookup    — and only then does the row exist to talk about.
// Moving 3 above 2, or folding the two-step lookup in 4 into one query, each turns a
// deliberate silence into an answer.
//
// ⚠⚠ THE TRY/CATCH IS THE MODULE-10 PATTERN — GA-T5/T8/T10 INHERIT IT VERBATIM.
// This is the first `async` handler in this file, and the asymmetry with the
// synchronous `/auth` beside it is not cosmetic: **Express 4 does not forward a
// rejected handler promise to the error middleware**, and the process runs under
// Node 20's default `--unhandled-rejections=throw`. So on this route — unlike every
// synchronous one around it — a throw ANYWHERE AFTER THE `await` (the SELECT, the
// `google_email` UPDATE, `createFriendSession`'s INSERT under `SQLITE_BUSY`) would
// leave the client with NO RESPONSE AT ALL **and kill the process**. On a public,
// unauthenticated endpoint.
//
// No attacker-reachable throw exists today — `verifyGoogleIdToken` returns on every
// path and `v.identity.sub` is a guaranteed non-empty string on both the seam and the
// real path — so this is infrastructure-fault-only. It is here because "no reachable
// throw" is a property of code four other rows are about to extend, not a property of
// the route. Follows `invitations.js:287`'s precedent. Module 10 adds five async
// handlers, one of them on the public `POST /invitations/register`: every one of them
// gets this wrapper.
router.post('/auth/google', authLimiter, async (req, res) => {
  try {
    // 1. The uniform feature-off guard (§UC-GA-002) — one decision, one place.
    const notConfigured = requireGoogleAuthConfigured();
    if (notConfigured) {
      return res.status(notConfigured.status).json({ error: notConfigured.error });
    }

    // 2. Modern mode only (resolved decision #2, consistent with module 09's magic
    //    link). The legacy shared password and a per-person Google identity are
    //    contradictory models; a friend on a shared-password deployment has no personal
    //    account for Google to be an alternative credential FOR.
    if (getAuthMode() !== 'modern') {
      return res.status(409).json({
        error: 'Prihlásenie cez Google je dostupné až po prechode na osobné prihlasovanie',
        field: 'auth_mode'
      });
    }

    // 3. ⚠ network I/O — MUST stay outside any db.transaction (helpers/google-auth.js).
    //    The IA-T3 structural rule: better-sqlite3 transactions are synchronous, and a
    //    JWKS fetch inside one would hold the write lock across a network round trip.
    //    Verify FIRST, then touch the database with the resolved `sub` in hand.
    //    ⚠ The result is ALWAYS TRUTHY — branch on `.error`, never on falsiness.
    const v = await verifyGoogleIdToken(req.body?.id_token);
    if (v.error) {
      return res.status(v.status).json({ error: v.error, ...(v.field && { field: v.field }) });
    }

    // 4. ⚠ TWO STEPS, AND NO `active` FILTER — deliberately (§UC-GA-003). A single
    //    `WHERE google_sub = ? AND active = 1` would collapse the two cases below into
    //    one message: a deactivated friend (or anyone holding their Google account)
    //    would be told "not linked", which is both false and an inactive-account oracle
    //    in the other direction. The linked/unlinked hint is a recorded, accepted
    //    disclosure for accounts that exist and are usable; the state of a DEACTIVATED
    //    account is not.
    const friend = db.prepare('SELECT * FROM friends WHERE google_sub = ?').get(v.identity.sub);
    if (!friend) {
      return res.status(401).json({
        error: 'Tento Google účet nie je prepojený so žiadnym účtom. Prihláste sa menom a heslom a prepojte ho v profile.',
        code: 'not_linked'
      });
    }
    if (!friend.active) {
      // The same generic message password login gives, byte for byte, and with no
      // `code`: an inactive friend must neither log in nor learn their linked state.
      return res.status(401).json({ error: 'Nesprávne prihlasovacie údaje' });
    }

    // `google_email` is a DISPLAY-ONLY column (§UC-GA-001) — never a matching key — so
    // refreshing it here is free of identity consequences. `sub` is what identity is,
    // and a login never rewrites it. ⚠ AFTER the active check, so a refused login
    // writes nothing at all.
    if (v.identity.email && v.identity.email !== friend.google_email) {
      db.prepare('UPDATE friends SET google_email = ? WHERE id = ?').run(v.identity.email, friend.id);
    }

    // ⚠ ALWAYS the 60-day horizon — product decision 2026-08-20, superseding the
    // shared remember-me contract this branch used to copy from the password
    // branches (module 09 §UC-ML-002). The owner's report: on a phone, a
    // Google-linked friend had to sign in again every day, because the
    // "Zapamätať si ma" checkbox lives inside the PASSWORD field group
    // (§UC-GA-005 seam) and nobody tapping the Google button below the divider
    // ever ticks it — so Google logins always got the 24 h default. A Google
    // sign-in is inherently "my own device", so it opts in by construction.
    // The client no longer sends `remember` on this route; a stale client that
    // still does is ignored either way. Password branches are UNCHANGED.
    const session = createFriendSession(friend.id, { remember: true });
    setSessionCookie(res, session); // 2026-10-07 — the ITP-proof backup copy

    // ⚠ HAND-PICKED, NEVER A `SELECT *` SPREAD. `friend` above is a full row and holds
    // `password_hash`, `access_token`, `invite_code` and `google_sub`; every one of them
    // is a credential or an identity key. This literal is byte-compatible with the
    // personal branch of `POST /friends/auth` plus the two additive Google fields — the
    // frontend takes the EXACT post-login path of a password login, so any divergence
    // here is a divergence in that path.
    return res.json({
      success: true,
      // 18 §UC-PI-013 — login payload 3 of 4 (`explainer_seen_at`), byte-identical to
      // the personal branch it is documented above as matching.
      friend: { id: friend.id, name: friend.name, uid: friend.uid, username: friend.username, packeta_address: friend.packeta_address, explainer_seen_at: friend.explainer_seen_at ?? null },
      token: session.token,
      expiresAt: session.expiresAt,
      // ⚠ NOT the hardcoded `true` the password branch can afford: a friend created by
      // a Google-attached registration may have no password at all.
      //
      // ⚠ THE CONSUMER NOW EXISTS (GA-T11) — and the history matters, because this
      // field is the ONLY thing that decides which of two folds the profile modal
      // renders. `hasCredentials` gates the CHANGE-password fold, which is hidden when
      // false, and `needsCredentialSetup` only fires in transition mode: for one whole
      // module a friend with no `password_hash` had NO on-screen path to set one
      // (`PUT /:id/change-password` 400s for them, and GA-T7 could not close it because
      // the fix is a new backend route with its own security review). GA-T11 shipped
      // that route (`POST /:id/set-password`, modern mode only) and the matching
      // "Nastaviť heslo" fold. So `hasCredentials: false` is now ACTIONABLE on this
      // exact login path — the Google login is the only modern-mode mint that can
      // produce it — and the value here stays load-bearing for it.
      hasCredentials: !!friend.password_hash,
      // Resolved decision #1 — a Google login honours the forced-change gate exactly
      // like a password login. The flag means an ADMIN-KNOWN password exists on the
      // row; a login path that bypassed the gate would leave it valid indefinitely.
      mustChangePassword: !!friend.must_change_password,
      googleLinked: true,
      googlePromptDismissed: !!friend.google_prompt_dismissed
    });
  } catch (e) {
    // The token is never logged (it is a live credential); `e.message` only, the
    // FUP-T3/FUP-T7 bounded-log rule for public routes.
    console.error(`[friends] google login failed: ${String(e?.message || e).slice(0, 300)}`);
    return res.status(500).json({ error: 'Prihlásenie zlyhalo' });
  }
});

// ---------------------------------------------------------------------------
// 2026-10-07 — SESSION RESTORE + LOGOUT off the session COOKIE
// (`middleware/friend-auth.js` §the session COOKIE explains why it exists).
//
// `POST /session/restore` — called by `FriendPortal.vue` ONLY when localStorage holds
// no session (the iOS Safari 7-day wipe, a second origin, a cleared site). It answers
// the cookie's still-valid session as `{ friend: {id, name, uid}, token, expiresAt }`
// — the SAME token, never a new one, so restoring mints nothing and a revoked row
// (password change, admin reset, logout) cannot come back. ⚠ A RESTORE IS NOT A
// LOGIN: no `explainer_seen_at`, no `mustChangePassword`, no Google-prompt fields —
// the client takes its existing restore path, which opens no gate (18 §UC-PI-013).
// Every miss (no cookie, bad shape, expired/deleted row, inactive friend) is ONE
// uniform 401 that also clears the cookie. POST + `no-store`: a token in a body must
// not be cacheable or prefetchable. No limiter: the only input is a 256-bit token.
//
// `POST /session/logout` — deletes the presented cookie's session row and clears the
// cookie. Idempotent 200 (no cookie ⇒ nothing to do). HttpOnly means the client
// cannot clear the cookie itself, so `switchUser()` calls this; without it a logout
// followed by a reload would restore the session it just ended.
// ---------------------------------------------------------------------------
router.post('/session/restore', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const token = readSessionCookie(req);
  const row = token
    ? db.prepare(
      `SELECT s.token, s.expires_at, f.id, f.name, f.uid, f.active
         FROM friend_sessions s JOIN friends f ON f.id = s.friend_id
        WHERE s.token = ? AND s.expires_at > ?`
    ).get(token, Date.now())
    : null;
  if (!row || !row.active) {
    clearSessionCookie(res);
    return res.status(401).json({ error: 'Žiadne uložené prihlásenie' });
  }
  return res.json({
    friend: { id: row.id, name: row.name, uid: row.uid },
    token: row.token,
    expiresAt: row.expires_at,
  });
});

router.post('/session/logout', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const token = readSessionCookie(req);
  if (token) db.prepare('DELETE FROM friend_sessions WHERE token = ?').run(token);
  clearSessionCookie(res);
  return res.json({ success: true });
});


// GET /friends/login-list - Public minimal list for the legacy/transition login
// dropdown: id + name + hasCredentials only (no contact data, balances or
// usernames — the full list at GET / stays admin-only, SEC-P1). In modern mode
// the dropdown doesn't exist, so don't expose names at all.
router.get('/login-list', (req, res) => {
  if (getAuthMode() === 'modern') {
    return res.json([]);
  }
  const rows = db.prepare('SELECT id, name, password_hash FROM friends WHERE active = 1 ORDER BY name').all();
  res.json(rows.map(f => ({ id: f.id, name: f.name, hasCredentials: !!f.password_hash })));
});

// GET /friends/:id/profile - Own full profile (owner token required). Used to
// hydrate the portal after login/session-restore now that the login page no
// longer receives the admin-only friends list.
router.get('/:id/profile', (req, res) => {
  const owner = requireFriendOwner(req, req.params.id);
  if (owner.error) {
    return res.status(owner.status).json({ error: owner.error });
  }

  const friend = db.prepare('SELECT * FROM friends WHERE id = ? AND active = 1').get(req.params.id);
  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený alebo je neaktívny' });
  }
  friend.hasCredentials = !!friend.password_hash;
  const payload = sanitizeFriend(friend);
  // ⚠ FUP-T20 — `friends.display_name` is the ADMIN-ONLY note (11 §UC-FC-001:
  // "Poznámka … never shown to the friend"; the column name is a historical
  // misnomer). This route does `SELECT *`, so the note was travelling to the
  // friend's browser; nothing rendered it, but it was one DevTools tab from
  // visible.
  //
  // ⚠ STRIPPED HERE, NOT IN `sanitizeFriend` — and that is the whole point of
  // this line. `sanitizeFriend` has SEVEN call sites, several of them admin
  // routes (`GET /`, `GET /:id/detail`, `POST /`, `PATCH /:id`, …), and
  // `AdminFriends.vue` reads `display_name` for its Poznámka column off exactly
  // those. Stripping it centrally would silence the leak and silently blank the
  // admin's note everywhere. `sanitizeFriend` stays the one home for CREDENTIAL
  // stripping (11 §UC-FC-005); audience-scoped fields belong to their route.
  delete payload.display_name;
  res.json(payload);
});

// POST /friends/:id/setup-credentials - Set username + password for first time
router.post('/:id/setup-credentials', (req, res) => {
  const validation = validateFriendAuth(req);
  if (validation.error) {
    return res.status(validation.status).json({ error: validation.error });
  }

  const friendId = req.params.id;

  // If authenticated via token, verify the token owner matches the requested friend
  if (validation.friendId && String(validation.friendId) !== String(friendId)) {
    return res.status(403).json({ error: 'Nemáte oprávnenie upravovať iného používateľa' });
  }

  const { username, password } = req.body;

  const friend = db.prepare('SELECT * FROM friends WHERE id = ? AND active = 1').get(friendId);
  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  // First-time only — if credentials already set, use change-password instead
  if (friend.password_hash && friend.username) {
    return res.status(409).json({ error: 'Prihlasovacie údaje sú už nastavené. Použite zmenu hesla.' });
  }

  // Validate username
  const usernameError = validateUsername(username);
  if (usernameError) {
    return res.status(400).json({ error: usernameError });
  }

  if (isUsernameTaken(username.toLowerCase(), friendId)) {
    return res.status(409).json({ error: 'Užívateľské meno je už obsadené' });
  }

  // ⚠ Type-guard BEFORE `hashPassword` (FUP-T11), the HASH half of the split — see
  // the note on `hashPassword` in `middleware/friend-auth.js` for why this rule lives
  // at the route rather than in the helper. `!password || password.length < 8` read
  // `.length` off whatever the body carried, so `{"password":{"length":12}}` cleared
  // it — and so did a number and `true`, whose `.length` is `undefined` and
  // `undefined < 8` is `false`. All of them reached `bcrypt.hashSync`, which throws
  // `Illegal arguments` ⇒ 500 plus a stack log for a merely malformed body. This
  // route is reachable with the shared friends password, so that stack was cheap to
  // trigger. Nothing is loosened: the status and the message are unchanged, a short
  // string and an absent one still 400s — only non-strings move 500 → 400.
  if (typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'Heslo musí mať aspoň 8 znakov' });
  }

  // ⚠ bcrypt runs ABOVE the transaction (the IA-T3 invariant: better-sqlite3
  // transactions are synchronous, so a ~62 ms hash inside one holds the write lock for
  // its whole duration). Everything below the boundary is pure SQL.
  const passwordHash = hashPassword(password);

  // §UC-ML-009 rule 2 — a `password_hash` write and the magic-link delete are ONE
  // transaction, so no state exists in which the new password is live while a link
  // mailed before it is still redeemable. Conservative hygiene only: §UC-ML-005's own
  // `active`/`password_hash` checks remain the load-bearing gate (see
  // `invalidateLoginTokens`).
  db.transaction(() => {
    db.prepare('UPDATE friends SET username = ?, password_hash = ?, must_change_password = 0 WHERE id = ?')
      .run(username.toLowerCase(), passwordHash, friendId);
    invalidateLoginTokens(friendId);
  })();

  // Create new session with credentials.
  // ⚠ Read the presenting session's expiry BEFORE invalidating — that call
  // deletes the very row we are reading. Carrying it over is what stops a friend
  // who opted into 60 days being silently dropped to 24 h just because they set
  // their own login mid-session (09 §UC-ML-002 item 2). Null (shared-password
  // caller, no session row) falls through to the 24 h default.
  const carryExpiry = presentedSessionExpiry(req);
  invalidateFriendSessions(friendId);
  // ⚠ `via` is deliberately NOT carried over — see change-password below.
  const session = createFriendSession(friendId, { expiresAt: carryExpiry });
  setSessionCookie(res, session); // 2026-10-07 — the ITP-proof backup copy

  const updated = db.prepare('SELECT id, name, uid, username FROM friends WHERE id = ?').get(friendId);
  res.json({ success: true, friend: updated, token: session.token, expiresAt: session.expiresAt });
});

// PUT /friends/:id/change-password - Change own password (requires token auth)
router.put('/:id/change-password', (req, res) => {
  const validation = validateFriendAuth(req);
  if (validation.error) {
    return res.status(validation.status).json({ error: validation.error });
  }

  // Must be authenticated via token and match the friend ID
  if (!validation.friendId || String(validation.friendId) !== String(req.params.id)) {
    return res.status(403).json({ error: 'Nemáte oprávnenie meniť heslo iného používateľa' });
  }

  const friendId = req.params.id;
  const { currentPassword, newPassword } = req.body;

  const friend = db.prepare('SELECT * FROM friends WHERE id = ? AND active = 1').get(friendId);
  if (!friend || !friend.password_hash) {
    return res.status(400).json({ error: 'Nemáte nastavené osobné heslo' });
  }

  // ⚠ THE WAIVER, read from the SESSION ROW and from nowhere else (09 §UC-ML-008,
  // resolved conflict #5). `presentedSessionVia` resolves `friend_sessions.via` for the
  // token this request presented; a `via`/`viaMagicLink` in the BODY is ignored, and
  // must stay ignored — honouring one would let any friend session skip password proof.
  // The ownership check above (`validation.friendId` vs `req.params.id`) is unchanged,
  // so the waiver relaxes exactly one check and confines it to the caller's own account.
  //
  // Justification is the one the `must_change_password` branch already states below:
  // the valid session token proves the friend just authenticated — here it proves
  // control of the account's e-mail, which is the recovery trust anchor.
  //
  // ⚠ It is short-lived BY CONSTRUCTION, in two ways, and neither is incidental:
  //   1. the re-mint at the bottom of this handler deliberately writes NULL `via`, so
  //      ONE successful change puts the account back on password proof;
  //   2. `presentedSessionVia` filters on `expires_at > now`, and a magic-link session
  //      is a fixed 24 h (§UC-ML-005) with no remember-me opt-in.
  // The residual 24 h window is a RECORDED ACCEPTED RISK (§UC-ML-008 / §Accepted
  // risks) — inherent to the trust model, since holding the mailbox already grants
  // exactly this power via a fresh link. Do not "harden" it with a re-authentication
  // prompt; that would make the recovery flow a dead end again.
  const viaMagicLink = presentedSessionVia(req) === 'magic_link';

  // Normal change requires the current password. But when an admin reset the
  // password (must_change_password), the valid session token already proves the
  // friend just authenticated with the admin-issued password, so skip the
  // re-entry and let them pick their own password directly (forced-change #3).
  if (!friend.must_change_password && !viaMagicLink) {
    // ⚠ Type-guard BEFORE `comparePassword`: bcryptjs THROWS on a non-string, so an
    // absent `currentPassword` used to leave this route on the 500 path — an
    // unhandled-exception shape for what is simply a failed proof. Refusing it as the
    // 401 it always was cannot loosen anything (a non-string could never have matched
    // a hash), and it is what makes the body-flag bypass test assert ONE clean status.
    if (typeof currentPassword !== 'string' ||
        !comparePassword(currentPassword, friend.password_hash)) {
      return res.status(401).json({ error: 'Aktuálne heslo nie je správne' });
    }
  }

  // ⚠ Type-guard, the SYMMETRIC CASE to `currentPassword` above (ML-T6 review).
  // `!newPassword || newPassword.length < 8` let any object with a `length` ≥ 8 —
  // `{"newPassword":{"length":12}}` — through to `hashPassword`, which throws
  // `Illegal arguments: object, string` ⇒ 500 `Nieco sa pokazilo` plus a server-log
  // entry, for what is simply a malformed body. The §UC-ML-008 waiver above made that
  // path reachable WITHOUT password proof (own account only, so log noise and a wrong
  // status rather than an authz hole), which is what promoted it from latent to worth
  // fixing. Nothing is loosened: the message and status are unchanged, a short string
  // still 400s and a valid string still succeeds — only non-strings move 500 → 400.
  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return res.status(400).json({ error: 'Nové heslo musí mať aspoň 8 znakov' });
  }

  // ⚠ bcrypt ABOVE the transaction (the IA-T3 invariant — see setup-credentials).
  const newHash = hashPassword(newPassword);

  // §UC-ML-009 rule 2, and this is the call site the rule was written for: the friend
  // who just recovered by e-mail sets their own password here, and the link that got
  // them in — plus any other outstanding one — dies with the same write. Conservative
  // hygiene only (see `invalidateLoginTokens`).
  db.transaction(() => {
    db.prepare('UPDATE friends SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(newHash, friendId);
    invalidateLoginTokens(friendId);
  })();

  // Invalidate all sessions and create a new one.
  // ⚠ Capture the presenting session's expiry BEFORE invalidating (that call
  // deletes the row). A remembered friend who changes their password keeps the
  // 60-day horizon they opted into — never extended, never silently shortened
  // to 24 h (09 §UC-ML-002 item 2).
  const carryExpiry = presentedSessionExpiry(req);
  invalidateFriendSessions(friendId);
  // ⚠ `via` is deliberately NOT carried over, and this is load-bearing: the
  // re-minted session proves a FRESH password, so its NULL `via` is exactly what
  // retires the §UC-ML-008 `currentPassword` waiver. Carrying 'magic_link'
  // across a password change would keep the waiver alive indefinitely.
  const session = createFriendSession(friendId, { expiresAt: carryExpiry });
  setSessionCookie(res, session); // 2026-10-07 — the ITP-proof backup copy

  res.json({ success: true, token: session.token, expiresAt: session.expiresAt });
});

// POST /friends/:id/set-password — the FIRST password for a friend who has NONE
// (GA-T11; 10 §UC-GA-004's security model, §UC-GA-007's surface).
//
// ⚠⚠ WHY A FOURTH CREDENTIAL ROUTE, when two already exist. Neither fits, and the
// two reasons are different — do not "consolidate" them later without re-reading both.
//   · `PUT /:id/change-password` (above) answers 400 `Nemáte nastavené osobné heslo`
//     for exactly this friend. It CHANGES a password; there is none to change, and its
//     `currentPassword` proof has nothing to compare against.
//   · `POST /:id/setup-credentials` (above) would NOT refuse them — its 409 needs
//     `password_hash` AND `username`, and this friend has neither — so the mismatch is
//     SECURITY, not status codes. That route serves the TRANSITION-mode
//     `needsCredentialSetup` flow, i.e. it runs BY DEFINITION while `auth_mode` is not
//     modern, so it cannot carry the modern-mode guard below without breaking the one
//     flow it exists for. Adding the guard there is the "obvious" simplification and
//     it is wrong.
//
// ⚠⚠ THE MODERN-MODE GUARD IS THE LOAD-BEARING CONTROL, NOT THE OWNERSHIP CHECK —
// GA-T5's finding, restated here because this route writes a credential and the
// distinction decides whether it is safe. `requireGoogleLinkOwner` below closes only
// the ONE-REQUEST form of shared-password auth (the bare `X-Friends-Password` header).
// The TWO-REQUEST form survives it completely: while `auth_mode` is legacy or
// transition, `POST /friends/auth` with `{ password: <shared>, friendId: <anyone> }`
// mints a session that IS the victim's resolved identity, so every ownership check
// downstream passes for anyone holding the office password. Refusing the WRITE outside
// modern mode is what stops a PLANTED password — a permanent alternative credential
// that would activate the moment the admin flips to modern and survive the victim's
// own later password change. It costs a legitimate friend nothing: outside modern mode
// they already have `setup-credentials` (transition) and, in legacy mode, no personal
// login exists to use the password with in the first place.
//
// ⚠ NO RATE LIMITER, and that is a decision, not an omission (§UC-GA-013's
// one-sentence rule: the buckets are for CREDENTIAL GUESSING). This route verifies
// nothing attacker-suppliable — it demands the friend's own session, minted behind
// `authLimiter` — so there is no secret here to probe. Its two siblings
// (`setup-credentials`, `change-password`) hash a password with no limiter for the
// same reason, and singling this one out would buy nothing while breaking that
// symmetry. The five buckets in `middleware/rate-limit.js` stay five and stay separate.
//
// ⚠ THE REACHABILITY FINDING (GA-T11, measured — it is why `username` is accepted).
// Every modern-mode session mint was walked: the personal login needs `password_hash`,
// the shared login is 401 in modern mode, `magic-link/redeem` needs `password_hash`,
// `POST /onboarding/:token` and 07's approval BOTH always write `username` AND
// `password_hash`, and a session minted before the flip does not survive it
// (`PUT /api/admin/settings` DELETEs every `friend_sessions` row on a mode change). The
// one remaining mint is `POST /friends/auth/google`, which needs `google_sub` alone.
// A friend who can reach this route therefore has `password_hash` NULL, and a password
// alone would give them nothing to type it beside — hence the optional `username`.
//
// ⚠ BUT `username` IS **NOT** GUARANTEED NULL ON SUCH A ROW, and that is exactly why
// the branch below is `if (username == null)` rather than an unconditional write.
// `PUT /:id/admin-username` (this file, ~line 1679) runs `UPDATE friends SET
// username = ? WHERE id = ?` and never touches `password_hash`, so an admin can hand a
// password-less friend a username — and it is the ONLY such writer (verified by
// walking every `UPDATE friends SET` / `INSERT INTO friends` in `backend/src`; the
// admin PATCH's allow-list is name/display_name/active/phone/email only — WA-T1 adds
// whatsapp_opt_in + the derived phone_e164, still no username). So the
// supplied `username` is honoured ONLY while `friends.username IS NULL` and is NEVER a
// rename — FUP-T20's product decision keeps the username read-only in the portal, and
// the admin renames. ⚠ Do not "simplify" this branch away as dead: deleting it turns a
// credential route into a portal-side rename, which is the decision FUP-T20 took
// against. `first-password.spec.js` builds the non-NULL row through that admin route
// and pins it.
router.post('/:id/set-password', (req, res) => {
  // 1. Ownership FIRST, so an anonymous caller gets the uniform 401 the api-security
  //    sweep asserts rather than the mode 409 below (GA-T5's ordering rule, and the
  //    reason `google-link` passes that sweep). `requireGoogleLinkOwner` is declared
  //    with the Google routes further down — it is the ONE home for "a resolved friend
  //    identity, never a bare shared password", and this is its fourth caller.
  const owner = requireGoogleLinkOwner(req, res);
  if (!owner) return;

  // 2. Modern mode only — see the block comment above. Byte-identical placement to
  //    `PUT /:id/google-link`: after the identity gate, before any state is read.
  if (getAuthMode() !== 'modern') {
    return res.status(409).json({
      error: 'Nastavenie vlastného hesla je dostupné až po prechode na osobné prihlasovanie',
      field: 'auth_mode'
    });
  }

  const friendId = req.params.id;
  const friend = db.prepare('SELECT id, name, uid, username, password_hash FROM friends WHERE id = ? AND active = 1').get(friendId);
  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  // 3. FIRST-time only. 409 rather than 400 deliberately: the request is well-formed
  //    and the caller is authorised — it conflicts with the CURRENT STATE of the
  //    account, which is what 409 says and what `setup-credentials` already answers
  //    for its own "already set" case. A 400 would read as "you sent junk", and the
  //    client's recovery is to use the change-password fold, not to fix the body.
  //    ⚠ Load-bearing beyond tidiness: without it this route would be a password
  //    change with NO `currentPassword` proof.
  if (friend.password_hash) {
    return res.status(409).json({ error: 'Heslo je už nastavené. Použite zmenu hesla.' });
  }

  // 4. The username, and ONLY when there is none. An existing one is never renamed
  //    here — a `username` in the body is simply not read in that case.
  //    ⚠ `typeof === 'string'` BEFORE `.toLowerCase()` (the FUP-T12 class:
  //    `{"username":{"toLowerCase":1}}` is "1 is not a function", i.e. a 500 plus a
  //    stack in the log for a merely malformed body). `validateUsername` then answers
  //    the same "je povinne" message for a null as for an absent one.
  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  let username = friend.username;
  if (username == null) {
    const requested = typeof body.username === 'string' ? body.username.toLowerCase().trim() : null;
    const usernameError = validateUsername(requested);
    if (usernameError) {
      return res.status(400).json({ error: usernameError, field: 'username' });
    }
    if (isUsernameTaken(requested, friendId)) {
      return res.status(409).json({ error: 'Užívateľské meno je už obsadené', field: 'username' });
    }
    username = requested;
  }

  // 5. ⚠ Type-guard BEFORE `hashPassword` (FUP-T11, the HASH half of the split — see
  //    `setup-credentials` above for why the rule lives at the route and not in the
  //    helper). `!password || password.length < 8` reads `.length` off whatever the
  //    body carried, so `{"password":{"length":12}}`, a number and `true` all reach
  //    `bcrypt.hashSync`, which throws `Illegal arguments` ⇒ 500. Same status, same
  //    message, same refusal for a short string — only non-strings move 500 → 400.
  const password = body.password;
  if (typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'Heslo musí mať aspoň 8 znakov' });
  }

  // ⚠ bcrypt runs ABOVE the transaction (the IA-T3 structural invariant, restated
  // because no test can hold it: better-sqlite3 transactions are synchronous, so a
  // ~62 ms hash inside one would hold the write lock for its whole duration).
  // Everything below this line is pure SQL.
  //
  // ⚠ AND THERE IS NO `await` ANYWHERE IN THIS HANDLER, deliberately. That is what
  // makes the check-then-write above atomic under PM2 `instances: 1` — the
  // `password_hash` re-read and the `isUsernameTaken` pre-check cannot be interleaved
  // with another request. Adding an await (a token verification, a mail send) would
  // reopen both races and would require the re-check-before-write that CLAUDE.md
  // mandates for that case. The catch below is the GSO-T10 second layer, which covers
  // the PM2-cluster scenario the pre-check cannot.
  const passwordHash = hashPassword(password);

  try {
    // §UC-ML-009 rule 2 — a `password_hash` write and the magic-link delete are ONE
    // transaction, exactly as `setup-credentials` and `change-password` do it.
    // Conservative hygiene only (§UC-ML-005's own checks remain the load-bearing gate).
    // ⚠ `must_change_password = 0` is named literally and in the safe direction: the
    // friend CHOSE this password, so nothing is forced. (No reachable state has it set
    // while `password_hash` is NULL — the admin reset writes both — so this is belt
    // and braces, not a behaviour.)
    // ⚠ `AND password_hash IS NULL` is the SECOND LAYER on the first-time-only rule —
    // the same dual-layer shape the username collision already had (GSO-T10), and it
    // is here so a reader does not have to wonder why one check had two layers and the
    // other one. The app-level `if (friend.password_hash)` above remains the
    // load-bearing half under `instances: 1` (this handler holds no `await`, so nothing
    // can interleave); this clause is defence in depth against a future PM2 cluster
    // mode, which CLAUDE.md warns reopens exactly these races.
    //
    // ⚠ NO HTTP TEST CAN REACH THIS BRANCH, and that is recorded rather than faked:
    // under `instances: 1` the pre-check always answers first, so a test of "409 when a
    // password exists" proves the pre-check and says nothing about this clause. Same
    // situation as `writeGoogleLink`'s constraint translation, which is why that one is
    // exported and driven in a child process. Not worth restructuring this route for —
    // but do not read the missing test as a missing guard.
    //
    // ⚠ `changes === 0` means ONE thing here and it is not "not found": the row was
    // SELECTed a few lines up and friends are deactivated, never deleted, so the only
    // way to match zero rows is a concurrent writer having set `password_hash` first.
    // Hence the SAME 409 and the same sentence as the pre-check — one consistent answer
    // for one condition, never a 404.
    //
    // ⚠ The IA-T3 shape is intact: bcrypt is still above the boundary, and the
    // transaction still holds AT MOST the same two writes — the early return does
    // fewer, never more, and `invalidateLoginTokens` is deliberately inside the branch
    // so a refused write never drops the friend's outstanding magic links.
    const written = db.transaction(() => {
      const info = db.prepare(
        'UPDATE friends SET username = ?, password_hash = ?, must_change_password = 0 WHERE id = ? AND password_hash IS NULL'
      ).run(username, passwordHash, friendId);
      if (info.changes === 0) return false;
      invalidateLoginTokens(friendId);
      return true;
    })();

    if (!written) {
      return res.status(409).json({ error: 'Heslo je už nastavené. Použite zmenu hesla.' });
    }
  } catch (e) {
    // The dual-layer 409 (GSO-T10): `idx_friends_username` is a partial UNIQUE index,
    // and the app-level pre-check above is the load-bearing half under `instances: 1`.
    // Scoped to the username — any other constraint failure is a real server fault and
    // must keep its 500.
    const message = String(e?.message || '');
    if (/UNIQUE/i.test(message) && /username/i.test(message)) {
      return res.status(409).json({ error: 'Užívateľské meno je už obsadené', field: 'username' });
    }
    throw e;
  }

  // The "I have secured my account" event, handled exactly as `change-password` ends:
  // every session dies and the caller is handed a fresh one. It applies here for the
  // same reason it applies there — a friend who just gained a personal credential must
  // not leave a Google-minted session of theirs alive on another device — and the
  // re-mint is not optional: `invalidateFriendSessions` deletes the very token this
  // request presented, so without it the friend would be logged out by succeeding.
  //
  // ⚠ Read the presenting session's expiry BEFORE invalidating (that call deletes the
  // row we are reading): a friend on the Google login's 60-day horizon keeps it rather
  // than being silently dropped to 24 h for setting a password (09 §UC-ML-002 item 2).
  const carryExpiry = presentedSessionExpiry(req);
  invalidateFriendSessions(friendId);
  // ⚠ `via` is deliberately NOT carried over — see `change-password`: a NULL `via` is
  // what retires the §UC-ML-008 `currentPassword` waiver.
  const session = createFriendSession(friendId, { expiresAt: carryExpiry });
  setSessionCookie(res, session); // 2026-10-07 — the ITP-proof backup copy

  // ⚠ HAND-PICKED, NEVER A `SELECT *` SPREAD (11 §UC-FC-005's strip rule, inherited).
  // `hasCredentials` rides along so the client can flip the profile modal's fold from
  // "Nastaviť heslo" to "Zmeniť heslo" without a reload; `username` so it can render
  // the login the friend must now type.
  res.json({
    success: true,
    friend: { id: friend.id, name: friend.name, uid: friend.uid, username, hasCredentials: true },
    token: session.token,
    expiresAt: session.expiresAt
  });
});

// GET /friends/check-username/:username - Public check if username is available
router.get('/check-username/:username', (req, res) => {
  const username = req.params.username.toLowerCase();
  const usernameError = validateUsername(username);
  if (usernameError) {
    return res.json({ available: false, error: usernameError });
  }
  const taken = isUsernameTaken(username);
  res.json({ available: !taken });
});

// GET /friends/cycles - List cycles for authenticated friend
router.get('/cycles', (req, res) => {
  const validation = validateFriendAuth(req);
  if (validation.error) {
    return res.status(validation.status).json({ error: validation.error });
  }

  // ⚠ FUP-T15 — `?friendId[a]=1` on a query string reaches two binds below (the
  // per-friend order lookup and the subscription filter) and was a 500 + ~1 KB of
  // stack. Here "unbindable ⇒ absent" is the right branch and needs no extra gate:
  // both consumers are already `if (friendId)`, and an absent `?friendId` is the
  // shipped "list the cycles, carry no per-friend order" answer.
  const friendId = bindValue(req.query.friendId);

  // Get all cycles (open, locked, completed) with stored total_friends
  const cycles = db.prepare(`
    SELECT c.id, c.name, c.status, c.created_at, c.total_friends, c.expected_date, c.type, c.plan_note,
           c.opens_at, c.closes_at, c.stage,
           c.parcel_enabled, c.parcel_fee
    FROM order_cycles c
    WHERE c.name != '_placeholder'
    ORDER BY c.created_at DESC
  `).all();

  // Add friend's order status to each cycle
  const cyclesWithOrders = cycles.map(cycle => {
    let hasOrder = false;
    let orderTotal = 0;
    let orderStatus = null;
    let orderKilos = 0;
    let orderItemCount = 0;
    let orderPickupName = null;
    let orderPacketa = false;
    // 18 §UC-PI-002, ADDITIVE. `orderPaid` drives the locked own-order card's
    // Zaplatené/Nezaplatené badge (§UC-PI-007) and `orderHandedOver` the history
    // list's „Odovzdaná" badge (§UC-PI-009). Both default FALSE with no order, so
    // a cycle the friend never ordered from can never read as paid or handed over.
    //
    // ⚠ NEITHER IS A MONEY WRITE OR A MONEY READ. `paid` is the admin's toggle
    // (CLAUDE.md Money: `delivered` is host-only, `paid` admin-only) and
    // `handed_over_at` is LEDGER-NEUTRAL stage-3 data (module 16) — `packed` is
    // the money moment. This route publishes them, it does not act on them.
    let orderPaid = false;
    let orderHandedOver = false;

    if (friendId) {
      const order = db.prepare(`
        SELECT o.id, o.status, o.total, o.delivery_fee, o.packeta_address,
               o.paid, o.handed_over_at,
               o.pickup_location_id, o.pickup_location_note, pl.name as pickup_location_name,
               pc.name as pickup_collector_name
        FROM orders o
        LEFT JOIN pickup_locations pl ON pl.id = o.pickup_location_id
        LEFT JOIN pickup_locations pc ON pc.id = o.pickup_collector_id
        WHERE o.cycle_id = ? AND o.friend_id = ? AND o.status = 'submitted'
      `).get(cycle.id, friendId);

      if (order) {
        hasOrder = true;
        // ⚠ A SUM OF TWO MONEY COLUMNS, so it can drift even when both are clean:
        // 33.56 + 4.20 is 37.760000000000005. This is the "Objednané · X" figure on
        // the portal cycle card — displayed via `toFixed(2)`, so the drift is
        // invisible here, which is precisely how the QR bug survived to production.
        orderTotal = roundMoney((order.total || 0) + (order.delivery_fee || 0));
        orderStatus = order.status;

        // Calculate kilos for this friend's order only
        const friendKilosResult = db.prepare(`
          SELECT COALESCE(SUM(
            CASE
              WHEN oi.variant = '150g' THEN oi.quantity * 0.15
              WHEN oi.variant = '200g' THEN oi.quantity * 0.2
              WHEN oi.variant = '250g' THEN oi.quantity * 0.25
              WHEN oi.variant = '500g' THEN oi.quantity * 0.5
              WHEN oi.variant = '1kg' THEN oi.quantity * 1.0
              WHEN oi.variant = '20pc5g' THEN oi.quantity * 0.1
              WHEN oi.variant = '8pc12g' THEN oi.quantity * 0.096
              WHEN oi.variant = 'unit' THEN oi.quantity * COALESCE(p.weight_grams, 0) / 1000.0
              ELSE 0
            END
          ), 0) as orderKilos
          FROM order_items oi
          LEFT JOIN products p ON p.id = oi.product_id
          WHERE oi.order_id = ?
        `).get(order.id);
        orderKilos = friendKilosResult.orderKilos;

        // Calculate total item count (useful for bakery)
        const itemCountResult = db.prepare(`
          SELECT COALESCE(SUM(oi.quantity), 0) as itemCount
          FROM order_items oi
          WHERE oi.order_id = ?
        `).get(order.id);
        orderItemCount = itemCountResult.itemCount;
        // The friend's own answer first: whoever takes the bag over for them (PO
        // 2026-12-12) is what THEY chose — the bundle's place is the admin's logistics.
        orderPickupName = order.pickup_collector_name || order.pickup_location_name || order.pickup_location_note || null;
        orderPacketa = !!order.packeta_address;
        orderPaid = !!order.paid;
        orderHandedOver = order.handed_over_at != null;
      }
    }

    return {
      ...cycle,
      hasOrder,
      orderTotal,
      orderStatus,
      orderKilos,
      orderItemCount,
      orderPickupName,
      orderPacketa,
      orderPaid,
      orderHandedOver
    };
  });

  // Filter by friend's subscriptions (if they have any)
  let filteredCycles = cyclesWithOrders;
  if (friendId) {
    const subs = db.prepare('SELECT type FROM friend_subscriptions WHERE friend_id = ?').all(friendId);
    if (subs.length > 0) {
      const subscribedTypes = subs.map(s => s.type);
      filteredCycles = cyclesWithOrders.filter(c => {
        // Always show cycles where friend has an existing order
        if (c.hasOrder) return true;
        // Filter by subscription type
        return subscribedTypes.includes(c.type || 'coffee');
      });
    }
  }

  res.json(filteredCycles);
});

// Get all friends (global, optionally filter by active status) with balance (admin)
router.get('/', requireAdmin, (req, res) => {
  const activeOnly = req.query.active === 'true';
  const sql = activeOnly
    ? `SELECT f.*, COALESCE(SUM(t.amount), 0) as balance
       FROM friends f
       LEFT JOIN transactions t ON t.friend_id = f.id
       WHERE f.active = 1
       GROUP BY f.id
       ORDER BY f.name`
    : `SELECT f.*, COALESCE(SUM(t.amount), 0) as balance
       FROM friends f
       LEFT JOIN transactions t ON t.friend_id = f.id
       GROUP BY f.id
       ORDER BY f.name`;
  const friends = db.prepare(sql).all();

  // Attach subscriptions and credential info to each friend
  const allSubs = db.prepare('SELECT friend_id, type FROM friend_subscriptions').all();
  const subsMap = {};
  for (const s of allSubs) {
    if (!subsMap[s.friend_id]) subsMap[s.friend_id] = [];
    subsMap[s.friend_id].push(s.type);
  }
  for (const f of friends) {
    f.subscriptions = subsMap[f.id] || [];
    f.hasCredentials = !!f.password_hash;
    // Don't expose credential material to clients
    sanitizeFriend(f);
  }

  res.json(friends);
});

// Get friend balance and recent transactions (for friend portal, requires friend auth)
router.get('/:id/balance', (req, res) => {
  const owner = requireFriendOwner(req, req.params.id);
  if (owner.error) {
    return res.status(owner.status).json({ error: owner.error });
  }

  const friendId = req.params.id;

  const friend = db.prepare(`
    SELECT f.id, f.name, COALESCE(SUM(t.amount), 0) as balance
    FROM friends f
    LEFT JOIN transactions t ON t.friend_id = f.id
    WHERE f.id = ?
    GROUP BY f.id
  `).get(friendId);

  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  // Get last 5 transactions
  const transactions = db.prepare(`
    SELECT t.id, t.type, t.amount, t.note, t.created_at, c.name as cycle_name
    FROM transactions t
    LEFT JOIN orders o ON o.id = t.order_id
    LEFT JOIN order_cycles c ON c.id = o.cycle_id
    WHERE t.friend_id = ?
    ORDER BY t.created_at DESC
    LIMIT 5
  `).all(friendId);

  // 15 §UC-PL-003 item 4 — settling the WHOLE balance is a third debt with a third id
  // space (`friends.id`), so it gets its own variable symbol and its own reference.
  // Composed in `helpers/payment.js`, like the guest block: a second place that decided
  // what a payer owes is how two screens end up quoting one debt differently.
  //
  // ⚠ Publishing the admin's IBAN to an authenticated friend is what the friend ORDER
  // screen has always done (`GET /api/admin/payment-settings` is public); this route is
  // `requireFriendOwner`-guarded, so it is not a wider audience.
  res.json({
    balance: friend.balance,
    transactions,
    payment: balancePaymentBlock(friend)
  });
});

// Get friend detail with balance, transactions, and orders (admin)
router.get('/:id/detail', requireAdmin, (req, res) => {
  const friendId = req.params.id;

  const friend = db.prepare(`
    SELECT f.*, COALESCE(SUM(t.amount), 0) as balance
    FROM friends f
    LEFT JOIN transactions t ON t.friend_id = f.id
    WHERE f.id = ?
    GROUP BY f.id
  `).get(friendId);

  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  // Get all transactions for this friend
  const transactions = db.prepare(`
    SELECT t.*, o.cycle_id, c.name as cycle_name
    FROM transactions t
    LEFT JOIN orders o ON o.id = t.order_id
    LEFT JOIN order_cycles c ON c.id = o.cycle_id
    WHERE t.friend_id = ?
    ORDER BY t.created_at DESC
  `).all(friendId);

  // Get all orders for this friend
  const orders = db.prepare(`
    SELECT o.*, c.name as cycle_name
    FROM orders o
    JOIN order_cycles c ON c.id = o.cycle_id
    WHERE o.friend_id = ? AND o.status = 'submitted'
    ORDER BY o.submitted_at DESC
  `).all(friendId);

  res.json({
    friend: sanitizeFriend(friend),
    transactions,
    orders
  });
});

// Create new friend (global, no cycle_id required) (admin)
router.post('/', requireAdmin, (req, res) => {
  const check = validateAdminFriendFields(req.body || {});
  if (check.error) {
    return res.status(400).json({ error: check.error, field: check.field });
  }
  const { name, display_name, phone, email } = check.values;

  if (!name) {
    // Relabelled from 'Prihlasovacie meno je povinné' (11 §UC-FC-004) — `name` is a
    // display label and never was a login (07 §UC-IA-007 history).
    // ⚠ FUP-T21: the module-03 PATCH /:id/profile message below used to keep the OLD
    // copy on purpose; it no longer does (FUP-T20 relabelled the FRIEND portal field too).
    // ⚠ 'Meno a priezvisko je povinné' is ONE STRING WITH THREE HOMES IN THIS FILE:
    // here (POST /), the admin PATCH /:id, and the friend PATCH /:id/profile. They are
    // byte-identical by rule. GREP THE STRING before re-wording — change every hit or
    // none. (The two admin sites also carry `field: 'name'`; the friend route
    // deliberately does not — see the note there.)
    return res.status(400).json({ error: 'Meno a priezvisko je povinné', field: 'name' });
  }

  // Generate unique access token (kept for backwards compatibility)
  const access_token = nanoid(12);

  // Generate unique UID (8 alphanumeric characters)
  let uid = generateUid();
  while (db.prepare('SELECT id FROM friends WHERE uid = ?').get(uid)) {
    uid = generateUid();
  }

  // Generate unique invite code (5 characters)
  let invite_code = generateInviteCode();
  while (db.prepare('SELECT id FROM friends WHERE invite_code = ?').get(invite_code)) {
    invite_code = generateInviteCode();
  }

  // cycle_id column still has foreign key constraint, so we need a valid cycle_id
  // Use the first available cycle, or create a placeholder cycle if none exist
  // (shared with onboarding + approval — see helpers/friend-create.js, 07 §UC-IA-002)
  const cycleId = getPlaceholderCycleId();

  // Values are trimmed by validateAdminFriendFields; optional fields fall to NULL.
  // Still sets NO credentials — approval (07) and the per-row actions are the only
  // credential mints (11 §UC-FC-004: a rule, not an omission).
  //
  // WA-T1 (21 §UC-WA-002/003): `phone_e164` derived by `toE164()` (NULL when the phone
  // does not normalise — never a refusal), and `whatsapp_opt_in = 1` EXPLICITLY — PO
  // 2026-09-19 overturned UC-WA-003's `0` default for this one path: the admin creates
  // friends he already messages. (Approve + onboarding write 0.)
  const result = db.prepare(`
    INSERT INTO friends (cycle_id, name, display_name, uid, access_token, invite_code, active, phone, email,
                         phone_e164, whatsapp_opt_in)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 1)
  `).run(cycleId, name, display_name || null, uid, access_token, invite_code, phone || null, email || null,
    toE164(phone || null));

  const friend = db.prepare('SELECT * FROM friends WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json(sanitizeFriend(friend));
});

// Update friend (name, display_name, and/or active status) - Admin endpoint
router.patch('/:id', requireAdmin, (req, res) => {
  const body = req.body || {};
  // Deliberate: body validation runs BEFORE the existence lookup, so a malformed
  // body on a nonexistent id 400s rather than 404s (fail-fast on the request
  // shape; differs from the GSO-T5 existence-first convention, admin-only route).
  const check = validateAdminFriendFields(body);
  if (check.error) {
    return res.status(400).json({ error: check.error, field: check.field });
  }
  const { name, display_name, phone, email } = check.values;
  // WA-T1 (21 §UC-WA-003): the admin may switch the consent off on the friend's
  // request (or back on). Strict boolean, validated with the rest of the body shape.
  const optIn = parseWhatsappOptIn(body);
  if (optIn.error) {
    return res.status(400).json({ error: optIn.error, field: optIn.field });
  }
  // `active` keeps its existing truthy coercion (11 §UC-FC-004) — 0/false/1/true
  // are all in live use by shipped specs.
  const { active } = body;

  const friend = db.prepare('SELECT * FROM friends WHERE id = ?').get(req.params.id);

  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  // `name` present but blank after trim used to silently write '' — blanking the
  // display name in every list the friend appears in (11 §UC-FC-004). Absent stays
  // "untouched", as before.
  // ⚠ SECOND of the THREE homes of 'Meno a priezvisko je povinné' (POST / above, PATCH /:id/profile
  // below). Byte-identical by rule — grep the string, re-word every hit or none (FUP-T21,
  // whose first pass named only two of the three and had to be corrected in review).
  if (name !== undefined && !name) {
    return res.status(400).json({ error: 'Meno a priezvisko je povinné', field: 'name' });
  }

  const updates = [];
  const values = [];

  if (name !== undefined) {
    updates.push('name = ?');
    values.push(name);
  }
  if (display_name !== undefined) {
    updates.push('display_name = ?');
    values.push(display_name || null);
  }
  // ⚠ The invalidations MOVED down into the write transaction below (ML-T7). They used
  // to run here, while the `updates` array was still being built — i.e. BEFORE the
  // `active = 0` write they belong to, and outside any transaction. Same end state
  // (both calls are synchronous with nothing between them), but now a failed UPDATE
  // rolls the invalidations back with it instead of logging everyone out for a write
  // that never happened.
  let deactivating = false;
  if (active !== undefined) {
    updates.push('active = ?');
    values.push(active ? 1 : 0);
    if (!active) {
      deactivating = true;
    }
  }
  if (phone !== undefined) {
    updates.push('phone = ?');
    values.push(phone || null);
    // WA-T1: the derived twin travels with every phone write (a cleared phone ⇒ NULL).
    updates.push('phone_e164 = ?');
    values.push(toE164(phone || null));
  }
  if (email !== undefined) {
    updates.push('email = ?');
    values.push(email || null);
  }
  if (optIn.value !== undefined) {
    updates.push('whatsapp_opt_in = ?');
    values.push(optIn.value);
  }

  if (updates.length > 0) {
    values.push(req.params.id);
    db.transaction(() => {
      db.prepare(`UPDATE friends SET ${updates.join(', ')} WHERE id = ?`).run(...values);
      // §UC-ML-009 rule 3 — deactivation additionally deletes the friend's outstanding
      // magic links, in the same statement group as the `active = 0` write.
      // ⚠ Belt-and-braces: redemption's own `active = 1` check (§UC-ML-005) already
      // refuses an inactive friend, and §UC-ML-003's match refuses to mail them a new
      // one — those are the load-bearing gates and this delete is not a licence to
      // weaken them. `deactivating` can only be true when `updates` is non-empty (it
      // pushes `active = ?` itself), so nothing was lost by moving it in here.
      if (deactivating) {
        invalidateFriendSessions(req.params.id);
        invalidateLoginTokens(req.params.id);
      }
    })();
  }

  const updated = db.prepare('SELECT * FROM friends WHERE id = ?').get(req.params.id);
  res.json(sanitizeFriend(updated));
});

// Update own profile (name, packeta address and — since UC-FC-009 — the friend's
// own contact data) - requires friends password
// Note: display_name is admin-only and cannot be changed by friends
router.patch('/:id/profile', (req, res) => {
  const owner = requireFriendOwner(req, req.params.id);
  if (owner.error) {
    return res.status(owner.status).json({ error: owner.error });
  }

  const { name, packeta_address } = req.body;
  const friendId = req.params.id;

  // ⚠ UC-FC-009 CONTACT GATE — deliberately NARROWER than requireFriendOwner.
  //
  // requireFriendOwner resolves `friendId: null` for bare shared-password auth
  // while auth_mode is 'legacy' (its migration window), which means ANY friend
  // who knows the shared password can PATCH ANY other friend's row on this
  // route. That is tolerable for `name` / `packeta_address` (module 03's shipped
  // behaviour, cosmetic and self-correcting), but NOT for the contact half:
  // module 09 resolves a recovery request by a case-insensitive, trimmed e-mail
  // match with "exactly one active match" (ML-T2 normalises both sides in JS —
  // do not restore the SQL spelling this comment used to name; see
  // `routes/magic-link.js`), so an address planted on a victim who has none of their
  // own SURVIVES the flip to auth_mode 'modern' and becomes an account-takeover
  // seam. The blast radius outlives the migration window, so the window does not
  // get to cover it.
  //
  // Costs real users nothing: POST /friends/auth mints a per-friend session
  // token in BOTH login modes (see the requireHost comment in
  // middleware/friend-auth.js), so every friend who logged in through the portal
  // has a resolved identity. Same 401 message requireFriendOwner uses for the
  // no-identity case, so the client sees one consistent instruction.
  //
  // ⚠ WA-T1: `whatsapp_opt_in` joins the gate. It is CONSENT, which only the person
  // can give or withdraw — under bare shared-password auth anyone could otherwise opt a
  // colleague IN to WhatsApp messages (or out of them). A portal save always carries
  // the friend's own Bearer session, so this costs a real user nothing either.
  const touchesContact = req.body.phone !== undefined || req.body.email !== undefined
    || req.body.whatsapp_opt_in !== undefined;
  if (touchesContact && owner.friendId == null) {
    return res.status(401).json({ error: 'Prihláste sa svojím menom a heslom' });
  }

  const friend = db.prepare('SELECT * FROM friends WHERE id = ? AND active = 1').get(friendId);
  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený alebo je neaktívny' });
  }

  // Module 03's own name rule. ⚠ FUP-T21 — UC-FC-004's relabel HAS NOW REACHED THIS
  // ROUTE: it was held back only because the friend portal still labelled the field
  // "the login name", and FUP-T20 retired that label (the field is `Meno a priezvisko *`,
  // the PACKETA DELIVERY name — `friends.name` never was a login; the login is the
  // read-only `username`). The old copy therefore named a field that no longer exists
  // on any screen. ⚠ The message is byte-identical to the OTHER TWO homes of this string
  // in this file — `POST /` and the admin `PATCH /:id` — deliberately. Grep the string,
  // re-word every hit or none.
  // ⚠ TEXT ONLY — no `field` marker was added here, though the two admin sites have one.
  // ⚠ AND THE REASON IS NOT "a test pins the shape": VERIFIED (FUP-T21 review round 2) —
  // `nonstring-body-shape.spec.js` pins the STATUS and the `error` STRING (`toBe`) plus
  // `expectNoInternals()`, which only greps for stack traces and TypeError text. NOTHING
  // asserts the ABSENCE of a `field` key, so adding one here would red no test. Proven by
  // mutation: with `field:'name'` added, the suite stayed green. The real reason is
  // scope — FUP-T21 was a copy relabel, and widening a response contract nobody asked
  // about is a separate, deliberate decision that needs its own row. If you add it, add
  // the assertion that pins it at the same time.
  //
  // ⚠ META-LESSON, recorded because this comment itself got it wrong first: a comment
  // asserting "a test protects this" is a load-bearing claim. RUN the mutation before
  // writing it — an unverified safety claim is worse than none, because the next reader
  // trusts it instead of checking.
  //
  // ⚠ FUP-T12: the type guard is FOLDED INTO the existing rule, exactly as ML-T6 /
  // FUP-T10 / FUP-T11 folded theirs into a length rule — same status, same message,
  // no new branch. `!name.trim()` threw on every non-string AND on an explicit
  // `null` (`null !== undefined` is true), so `{name: null}` was a 500 too.
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) {
    return res.status(400).json({ error: 'Meno a priezvisko je povinné' });
  }

  // UC-FC-009: phone/email self-edit with UC-FC-004's exact bounds/type guards
  // ({error, field} 400s, trim, `@` leniency, null → '' → clears). Validated
  // BEFORE any write so a rejected field leaves the whole row unchanged.
  // Last write wins with the admin route — same as packeta_address today.
  const contact = validateAdminFriendFields(req.body, ['phone', 'email']);
  if (contact.error) {
    return res.status(400).json({ error: contact.error, field: contact.field });
  }
  const { phone, email } = contact.values;

  // ⚠ 18 §UC-PI-015 (PI-T10) — MOBIL IS REQUIRED, AND ONLY ON THIS ROUTE.
  //
  // `validateAdminFriendFields` is SHARED with `POST /` and the admin `PATCH /:id`,
  // where clearing a phone is shipped behaviour the admin still needs (a friend who
  // asks for their number to be removed). So the required rule lives HERE, in the
  // self-edit handler, and nowhere else — the admin half is pinned as still clearing
  // in `portal-profile-modal.spec.js` beside this route's refusal.
  //
  // `''` is the ONLY blank the validator can hand back: `adminString` maps an explicit
  // `null` to `''` and trims a string, so `{phone: null}` and `{phone: '   '}` both
  // arrive here as `''`. A non-string already 400'd above with the type-guard message.
  // Absent stays absent — a PATCH that does not mention the phone is not a clear.
  if (phone !== undefined && !phone) {
    return res.status(400).json({ error: 'Zadajte mobilné číslo', field: 'phone' });
  }

  // 21 §UC-WA-003 (WA-T1) — the WhatsApp consent, strict boolean, checked BEFORE any
  // write like every other rule on this route (a refused value leaves the row as it was).
  const optIn = parseWhatsappOptIn(req.body);
  if (optIn.error) {
    return res.status(400).json({ error: optIn.error, field: optIn.field });
  }

  // 23 §UC-MS-006 — the friend's own dose behind the cup estimate („Káva na jednu
  // šálku"). An integer inside `helpers/my-stats.js`'s bounds, or `null` = back to the
  // default; checked BEFORE any write like every other rule here. Not a contact field
  // and not consent, so it stays outside the gate above — it changes one sentence on
  // the friend's own statistics and nothing else reads it.
  const cupGrams = parseCupGrams(req.body);
  if (cupGrams.error) {
    return res.status(400).json({ error: cupGrams.error, field: cupGrams.field });
  }

  // ⚠ 18 §UC-PI-015 + PO 2026-09-19 („Packeta address server bound = add 160") —
  // the FIRST length rule this column has ever had, and it is deliberately NOT in
  // `ADMIN_FRIEND_FIELDS`. `friends.packeta_address` has exactly ONE writer in
  // `backend/src` (this statement; verified by walking every `UPDATE friends SET` and
  // `INSERT INTO friends` — the admin routes never write it and neither creation site
  // lists the column), so the bound has one home by construction. ⚠ `orders.packeta_address`
  // is a DIFFERENT column with its own rule in `routes/orders.js`; do not fold them.
  //
  // ⚠ FUP-T12's decision is kept intact: a NON-STRING is still treated as an absent
  // key (skipped write, rest of the PATCH applies), so the length rule can only fire
  // on a real string. Checked BEFORE any write, like every other rule on this route.
  if (typeof packeta_address === 'string' && packeta_address.trim().length > MAX_PACKETA_ADDRESS_LENGTH) {
    return res.status(400).json({
      error: `Adresa Packeta výdajného miesta je príliš dlhá (najviac ${MAX_PACKETA_ADDRESS_LENGTH} znakov)`,
      field: 'packeta_address',
    });
  }

  if (name !== undefined) {
    db.prepare('UPDATE friends SET name = ? WHERE id = ?').run(name.trim(), friendId);
  }

  // ⚠ FUP-T12 — the OPTIONAL-FREE-TEXT case, and it is fixed differently from the
  // required fields on purpose. ~~`packeta_address` has NO rule of its own on this
  // route, so there is no existing message to refuse a non-string with and the row
  // forbids inventing one.~~ ⚠ AMENDED BY PI-T10: it now HAS a rule — the 160 bound a
  // few lines up — but that rule deliberately does NOT change this decision, because a
  // length message is not a type message and FUP-T12's reasoning was about the TYPE.
  // A non-string is still treated as if the KEY WERE
  // ABSENT: the write is skipped and the rest of the PATCH still applies.
  //
  // ⚠ NOT `typeof x === 'string' ? x.trim() : null` — that answers 200 while silently
  // WIPING a real delivery address, which is strictly worse than the 500 it replaces.
  // `null` stays in, because clearing by null is the shipped convention this route
  // (and AdminFriends.vue's `trim() || null`) depends on.
  if (packeta_address !== undefined && (packeta_address === null || typeof packeta_address === 'string')) {
    db.prepare('UPDATE friends SET packeta_address = ? WHERE id = ?')
      .run(packeta_address?.trim() || null, friendId);
  }

  if (phone !== undefined) {
    // WA-T1 (21 §UC-WA-002): ONE statement, both columns — the derived twin can never
    // lag the phone it is derived from.
    db.prepare('UPDATE friends SET phone = ?, phone_e164 = ? WHERE id = ?')
      .run(phone || null, toE164(phone || null), friendId);
  }

  if (email !== undefined) {
    db.prepare('UPDATE friends SET email = ? WHERE id = ?').run(email || null, friendId);
  }

  if (optIn.value !== undefined) {
    db.prepare('UPDATE friends SET whatsapp_opt_in = ? WHERE id = ?').run(optIn.value, friendId);
  }

  if (cupGrams.value !== undefined) {
    db.prepare('UPDATE friends SET cup_grams = ? WHERE id = ?').run(cupGrams.value, friendId);
  }

  // WA-T1: `whatsapp_opt_in` + `phone_e164` join the answer — the portal MERGES this
  // object into its `currentFriend` (`FriendPortal.vue onProfileSaved`), so a key
  // missing here would leave the next modal open seeded from the stale value.
  // 23 §UC-MS-006: `cup_grams` rides the same merge — the cup estimate re-computes off
  // `currentFriend` the moment the modal closes, with no second request.
  const updated = db.prepare('SELECT id, name, uid, packeta_address, phone, email, phone_e164, whatsapp_opt_in, cup_grams FROM friends WHERE id = ?').get(friendId);
  res.json(updated);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 10 §UC-GA-004 — the FRIEND-OWNED Google link / unlink / prompt-dismiss routes
// ═══════════════════════════════════════════════════════════════════════════════
//
// ⚠ THESE ARE NOT THE ADMIN UNLINK. `DELETE /:id/google` (11 §UC-FC-006, further
// down, `requireAdmin`) is a DIFFERENT PATH on a DIFFERENT auth boundary,
// deliberately: an admin acting on somebody else's row and a friend acting on their
// own are not the same authorization question, so neither guard has to multiplex and
// `api-security.spec.js`'s anonymous-401 sweep stays unambiguous. Never merge them,
// and never build shared middleware between them.
//
// ⚠ THE GUARD ORDER IS OWNERSHIP → CONFIG, not config → ownership — the OPPOSITE of
// `POST /auth/google` above, and for a reason that only applies here. That route is
// PUBLIC, so "the feature is off" is the first thing it can honestly say. These three
// are owner-guarded, so authenticating first means (a) an anonymous caller gets the
// same 401 on every deployment, configured or not — which is what makes the
// target-agnostic anonymous sweep in `api-security.spec.js` correct rather than
// accidentally true of this gate — and (b) an unauthenticated stranger learns nothing
// about how the deployment is configured.

// The 409 body, ONCE. ⚠ It names NO friend — not the id, not the name, not the uid,
// not the address on the colliding account. Anything more turns "link my Google
// account" into a lookup oracle across the whole friend table for anyone who can
// obtain a Google token. Frozen because BOTH layers of the dual-layer 409 answer with
// this same object, and the whole point of one constant is that they cannot drift.
export const GOOGLE_LINK_CONFLICT = Object.freeze({
  error: 'Tento Google účet je už prepojený s iným účtom',
  field: 'google'
});

// Does this error come from `idx_friends_google_sub` (10 §UC-GA-001)?
//
// ⚠ BOTH halves are required. `friends.uid` and `friends.username` have unique
// indexes of their own, and a collision on either is a genuine 500 (nothing in this
// route writes them, so it would mean something is very wrong) — translating those
// into "your Google account is taken" would be a lie the caller cannot act on. The
// message half is what makes it specific; the code half is what keeps a message-only
// match from firing on some unrelated error text. The IA-T3 precedent.
function isGoogleSubConflict(e) {
  return typeof e?.code === 'string'
    && e.code.startsWith('SQLITE_CONSTRAINT')
    && /UNIQUE constraint failed: friends\.google_sub/.test(String(e?.message || ''));
}

/**
 * The link write — ONE `UPDATE`, and the SECOND layer of §UC-GA-004's dual-layer 409.
 *
 * ⚠ WHY THE TRANSLATION EXISTS AT ALL, AND WHICH LAYER IS LOAD-BEARING. Under
 * `instances: 1` with synchronous better-sqlite3, the route's app-level pre-check and
 * this UPDATE are separated by nothing — the route's only `await` (the verifier) is
 * already behind them — so no request can interleave and the PRE-CHECK is what fires
 * on every reachable path. This catch covers the PM2-cluster scenario the standing
 * concurrency caveat warns about, where a second process can link the sub between our
 * SELECT and our UPDATE. The GSO-T10 pattern: keep both, know which is which.
 *
 * ⚠ CONSEQUENCE FOR TESTING, recorded because it is not obvious: this branch is
 * UNREACHABLE OVER HTTP, so an HTTP test of "409 on a taken sub" proves the pre-check
 * and says nothing about this code. That is why it is a separate exported function —
 * `google-auth.spec.js` imports it into a throwaway process and calls it with a sub
 * that is already taken, i.e. with the pre-check skipped, against the real index.
 *
 * Exported for that test and for nothing else; the route is its only production
 * caller.
 *
 * @returns {{ok: true} | {conflict: typeof GOOGLE_LINK_CONFLICT}}
 */
export function writeGoogleLink(friendId, sub, email) {
  try {
    // ⚠ ONE UPDATE, and it names exactly two columns. A friend who is already linked
    // to a DIFFERENT account is REPLACED here with no unlink ceremony (§UC-GA-004) —
    // there is no delete-then-insert to half-apply, and no branch to get wrong.
    // ⚠ `google_prompt_dismissed` is not in this statement, in either direction.
    db.prepare('UPDATE friends SET google_sub = ?, google_email = ? WHERE id = ?')
      .run(sub, email ?? null, friendId);
    return { ok: true };
  } catch (e) {
    if (isGoogleSubConflict(e)) return { conflict: GOOGLE_LINK_CONFLICT };
    throw e;
  }
}

// The identity gate these routes add ON TOP of `requireFriendOwner` — the three Google
// routes below, and (GA-T11) `POST /:id/set-password` above, which is why this is a
// named function rather than three inline copies.
//
// `requireFriendOwner` resolves `{ friendId: null }` for bare shared-password auth
// while `auth_mode` is 'legacy' (its documented migration window), so without this gate
// the `X-Friends-Password` header alone would authorise a write to ANY friend's row.
// This is the `requireHost` precedent, which §UC-GA-004 names explicitly.
//
// ⚠⚠ AND IT IS NOT, BY ITSELF, A DEFENCE AGAINST THE SHARED PASSWORD — do not read it
// as one. It closes only the ONE-REQUEST form (the bare header). The TWO-REQUEST form
// survives it completely, because the legacy dropdown login mints a per-friend session
// for ANY friend from the shared password alone (`POST /friends/auth` with
// `{ password: <shared>, friendId: <anyone> }`, ~line 226) — so a holder of the office
// password can obtain a token that IS the victim's resolved identity, and every check
// in this function then passes. Reproduced end to end on the gate.
//
// What actually closes credential PLANTING is the modern-mode guard on
// `PUT /:id/google-link` below (resolved decision #2): in legacy mode a Google link
// cannot be used to log in at all, so refusing to create one costs nothing and removes
// the only write here whose blast radius OUTLIVES the migration window — a planted link
// is inert while legacy and becomes a permanent alternative credential the moment the
// admin flips to modern, surviving the victim's own password change (no other
// legacy-mode primitive does that: `setup-credentials` is first-time-only and
// `change-password` demands `currentPassword`). Same reasoning UC-FC-009 applied to the
// contact half of `PATCH /:id/profile` one screen up.
//
// ⚠ RESIDUAL, RECORDED RATHER THAN GUESSED AT: the two-request form still reaches the
// UNLINK and the PROMPT-DISMISS in legacy mode. Neither is credential planting — one
// severs a login method (recoverable: re-link from the profile), the other silences a
// prompt (recoverable: §UC-GA-007's manual trigger) — and §UC-GA-004 puts a mode guard
// on neither. Left as-is deliberately; a spec change is the way to move it, not a
// guess here.
function requireGoogleLinkOwner(req, res) {
  const owner = requireFriendOwner(req, req.params.id);
  if (owner.error) {
    res.status(owner.status).json({ error: owner.error });
    return null;
  }
  if (owner.friendId == null) {
    // The same sentence `requireFriendOwner` uses for the no-identity case in modern
    // mode, so the client sees one consistent instruction in both modes.
    res.status(401).json({ error: 'Prihláste sa svojím menom a heslom' });
    return null;
  }
  return owner;
}

// PUT /friends/:id/google-link — the friend links (or re-links) their own Google
// account (§UC-GA-004). Owner-guarded, `authLimiter`.
//
// ⚠ `authLimiter`, NOT a new bucket (§UC-GA-013's one-sentence rule): this endpoint
// ACCEPTS an ID token for verification, i.e. it performs the credential-check step, so
// forged-token probing is credential guessing and belongs in the strict 20/window
// bucket. The unlink and the prompt-dismiss below verify NOTHING and get no limiter
// beyond their auth guard — do not "harmonise" them onto one.
//
// ⚠ THE TRY/CATCH IS THE MODULE-10 PATTERN, INHERITED VERBATIM FROM
// `POST /auth/google` — see its comment. Express 4 does not forward a rejected handler
// promise, and the process runs under Node 20's `--unhandled-rejections=throw`, so on
// an `async` route a throw ANYWHERE AFTER THE `await` would leave the client with no
// response at all AND kill the process. Every async handler this module adds gets it.
router.put('/:id/google-link', authLimiter, async (req, res) => {
  try {
    const owner = requireGoogleLinkOwner(req, res);
    if (!owner) return;

    const notConfigured = requireGoogleAuthConfigured();
    if (notConfigured) {
      return res.status(notConfigured.status).json({ error: notConfigured.error });
    }

    // ⚠⚠ MODERN MODE ONLY — resolved decision #2, and on THIS route it is a security
    // control, not merely a consistency rule. `POST /auth/google` refuses in legacy
    // mode (line ~292, this response is byte-identical), so a link created here could
    // never be used to log in while legacy — but it would sit on the row waiting, and
    // the legacy shared-password login hands ANY holder of the office password a
    // session for ANY friend (see `requireGoogleLinkOwner` above). Refusing the WRITE
    // is what stops an attacker planting an alternative credential that activates on
    // the flip to modern. It costs a legitimate friend nothing they could have used.
    //
    // ⚠ It sits AFTER the ownership/identity gate so an anonymous caller still gets a
    // uniform 401 (the api-security sweep), and after the config guard so the
    // relative order of "feature off" vs "wrong mode" matches `POST /auth/google`.
    if (getAuthMode() !== 'modern') {
      return res.status(409).json({
        error: 'Prihlásenie cez Google je dostupné až po prechode na osobné prihlasovanie',
        field: 'auth_mode'
      });
    }

    // Cheap, and it runs BEFORE the network call: with a resolved owner this row
    // essentially must exist (the session points at it), but "essentially" is how an
    // UPDATE that matches zero rows gets to answer 200. The two Google columns come
    // along because the e-mail rule below needs the CURRENT state.
    const friend = db.prepare('SELECT id, google_sub, google_email FROM friends WHERE id = ?').get(req.params.id);
    if (!friend) {
      return res.status(404).json({ error: 'Priateľ nebol nájdený' });
    }

    // ⚠ network I/O — MUST stay outside any db.transaction (helpers/google-auth.js).
    // The IA-T3 structural rule: better-sqlite3 transactions are synchronous, and a
    // JWKS fetch inside one would hold the write lock across a network round trip.
    // Verify FIRST, then write with the resolved `sub` in hand. No test can hold this.
    // ⚠ The result is ALWAYS TRUTHY — branch on `.error`, never on falsiness.
    const v = await verifyGoogleIdToken(req.body?.id_token);
    if (v.error) {
      return res.status(v.status).json({ error: v.error, ...(v.field && { field: v.field }) });
    }

    // Layer 1 of the dual-layer 409: the app-level pre-check, and the one that
    // actually fires under `instances: 1`.
    //
    // ⚠ NO `active` FILTER. A deactivated friend still OWNS their `sub`: scoping this
    // to active rows would let anyone holding a deactivated colleague's Google account
    // take over their identity key, and would leave the partial index — the layer that
    // is NOT load-bearing here — as the only thing in the way.
    //
    // ⚠ `String(...)` on both sides: `req.params.id` is a string and the column is an
    // integer, and `!==` across those types would report a collision with the friend's
    // OWN row — turning the idempotent re-link (§UC-GA-004: same sub, same friend ⇒
    // 200) into a permanent 409 nobody could clear.
    const holder = db.prepare('SELECT id FROM friends WHERE google_sub = ?').get(v.identity.sub);
    if (holder && String(holder.id) !== String(friend.id)) {
      return res.status(409).json(GOOGLE_LINK_CONFLICT);
    }

    // ⚠ THE E-MAIL RULE, AND WHY IT IS NOT JUST `v.identity.email`. `google_email` is
    // NULL whenever the token's address was not `email_verified` (§UC-GA-002), so a
    // literal reading of §UC-GA-004's `SET google_sub = ?, google_email = ?` would let
    // a re-link with an unverified address SILENTLY WIPE a display address the friend
    // already has. `POST /auth/google` guards the same column for the same reason
    // (line ~333, "refresh only when the token carries one"), and the two Google write
    // paths must not disagree about it.
    //
    // ⚠ BUT ONLY FOR THE SAME `sub`. On a REPLACE (a different Google account) keeping
    // the old address would be actively wrong — the profile would show the PREVIOUS
    // account's e-mail beside the new link — so there it clears to NULL, which is the
    // honest "linked, no address to show" state §UC-GA-007 renders as "Prepojené".
    const sameSub = friend.google_sub != null && friend.google_sub === v.identity.sub;
    const email = v.identity.email ?? (sameSub ? friend.google_email ?? null : null);

    // Everything else is the same single UPDATE: an unlinked friend gets linked, the
    // same sub on the same friend refreshes the display-only address (idempotent 200),
    // and a different sub REPLACES the link outright.
    const written = writeGoogleLink(friend.id, v.identity.sub, email);
    if (written.conflict) {
      return res.status(409).json(written.conflict);
    }

    // ⚠ HAND-PICKED, NEVER A ROW SPREAD — `google_sub` never appears in any API
    // response (11 §UC-FC-005's strip rule, inherited by this module and pinned by a
    // raw-text regex in `google-auth.spec.js`). `googleEmail` is what was actually
    // STORED, not what the token carried, so the UI never shows an address the row
    // does not have.
    return res.json({ googleLinked: true, googleEmail: email });
  } catch (e) {
    // The token is never logged (it is a live credential); `e.message` only, the
    // FUP-T3/FUP-T7 bounded-log rule.
    console.error(`[friends] google link failed: ${String(e?.message || e).slice(0, 300)}`);
    return res.status(500).json({ error: 'Prepojenie Google účtu zlyhalo' });
  }
});

// DELETE /friends/:id/google-link — the friend severs their own link (§UC-GA-004).
// Owner-guarded, NO limiter (it verifies nothing), synchronous (no `await`, so no
// module-10 try/catch is needed — a sync throw still reaches Express).
router.delete('/:id/google-link', (req, res) => {
  const owner = requireGoogleLinkOwner(req, res);
  if (!owner) return;

  const notConfigured = requireGoogleAuthConfigured();
  if (notConfigured) {
    return res.status(notConfigured.status).json({ error: notConfigured.error });
  }

  const friend = db.prepare('SELECT id, password_hash FROM friends WHERE id = ?').get(req.params.id);
  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  // ⚠ 200 EVEN WHEN ALREADY UNLINKED — never 409 (the GSO-T5 DELETE-convergence
  // precedent): a DELETE converges on the requested END STATE, and here that state is
  // simply already current. The UPDATE is itself idempotent, so there is no branch.
  //
  // ⚠ THE UPDATE NAMES `google_sub` AND `google_email` ONLY, and the request body is
  // NEVER spread into it (the GSO-T5 single-owner-per-flag rule).
  //
  // ⚠ `google_prompt_dismissed` IS DELIBERATELY UNTOUCHED (module 10 §Resolved
  // decisions #3, which this route shares with the admin unlink below): the friend
  // switched the "prepojiť Google" prompt off themselves, and severing the LINK does
  // not get to re-enable the nagging. Their way back is the manual trigger in the
  // profile modal (§UC-GA-007), not a flag reset.
  db.prepare('UPDATE friends SET google_sub = NULL, google_email = NULL WHERE id = ?').run(req.params.id);

  // ⚠ NO `invalidateFriendSessions` HERE, DELIBERATELY — same reasoning as the admin
  // unlink below (11 §UC-FC-006, mirrored by §UC-GA-004): a Google link is a login
  // METHOD, not the session. Password auth is untouched by this write, so an existing
  // `friend_sessions` row still points at a credential that works. Logging a friend
  // out of the very screen they are standing on to unlink would be gratuitous.
  return res.json({
    googleLinked: false,
    googleEmail: null,
    // ⚠ A WARNING, NOT A REFUSAL (§UC-GA-004). A friend with no `password_hash` — a
    // Google-attached registration that never set one — has just removed their only
    // way in. It is still their account and the admin reset is the recovery path, so
    // the endpoint allows it and hands the UI the marker; GA-T7's confirm copy is the
    // consumer.
    ...(!friend.password_hash && { warning: 'no_password' })
  });
});

// POST /friends/:id/google-prompt-dismissed — "už sa nepýtať" (§UC-GA-004/006).
// Owner-guarded, no body, no limiter.
//
// ⚠ NO CONFIG GUARD, AND THAT ASYMMETRY IS THE SPEC'S (§UC-GA-004: "all answer 503
// when unconfigured EXCEPT prompt-dismiss, which has no Google dependency"). Recording
// that a friend does not want to be asked again is a local UI preference, not a Google
// operation — a deployment with the feature switched off must still be able to store
// it, or a later reconfiguration would resurrect a prompt the friend already silenced.
//
// ⚠ ONE-WAY BY DESIGN. Nothing in this module clears the flag: the manual profile
// trigger (§UC-GA-007) is the way back, not a reset. "Teraz nie" is client-side only
// and never reaches the server (§UC-GA-006) — do not add a body, and do not add an
// endpoint that unsets this.
router.post('/:id/google-prompt-dismissed', (req, res) => {
  const owner = requireGoogleLinkOwner(req, res);
  if (!owner) return;

  const friend = db.prepare('SELECT id FROM friends WHERE id = ?').get(req.params.id);
  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  // Idempotent by construction, and it touches NOTHING else — in particular not
  // `google_sub` / `google_email`, which is the same single-owner rule the unlink
  // above obeys in the other direction.
  db.prepare('UPDATE friends SET google_prompt_dismissed = 1 WHERE id = ?').run(req.params.id);

  return res.json({ googlePromptDismissed: true });
});

// POST /friends/:id/explainer-seen — the friend acknowledged „Ako to funguje"
// (18 §UC-PI-013, PI-T9). Friend-OWNED, no body.
//
// ⚠ THE SHARED-PASSWORD 401 IS THE POINT OF THIS ROUTE'S GUARD, not boilerplate.
// `requireFriendOwner` resolves `friendId: null` for bare `X-Friends-Password` auth in
// legacy mode, i.e. the caller proved only that they know a password the whole circle
// shares — NOT who they are. Every id in the URL would then be writable, so the write
// would stamp whoever the URL names and silently retire the explainer for a friend who
// never saw it (GA-T5's rule; the same shape the contact half of `PATCH /:id/profile`
// refuses one screen up). The damage is small but it is UNRECOVERABLE through the UI:
// nothing in this module clears the column. Same sentence as the other two no-identity
// refusals in this file, so the client sees one consistent instruction.
//
// ⚠ NO BODY IS READ, so the unbindable-shape class (`{}`, `true`, `[id]`, `'abc'`)
// cannot reach this handler at all — there is nothing here to 400 on, and adding a
// body would create the problem rather than solve it.
//
// ⚠ NO LIMITER. It verifies no credential (the session did that) and writes one
// timestamp once per friend per lifetime; `authLimiter` is for credential CHECKING
// (§UC-GA-013), and the five buckets are never collapsed or extended by habit.
router.post('/:id/explainer-seen', (req, res) => {
  const owner = requireFriendOwner(req, req.params.id);
  if (owner.error) {
    return res.status(owner.status).json({ error: owner.error });
  }
  if (owner.friendId == null) {
    return res.status(401).json({ error: 'Prihláste sa svojím menom a heslom' });
  }

  // ⚠ `active = 1`, and the message says so: a deactivated friend is not a friend this
  // surface writes for. The 404 is byte-identical to the other "unknown or inactive"
  // refusals in this file (`POST /auth`'s shared-password branch, `PATCH /:id/profile`).
  const friend = db.prepare('SELECT id, explainer_seen_at FROM friends WHERE id = ? AND active = 1').get(req.params.id);
  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený alebo je neaktívny' });
  }

  // ⚠ IDEMPOTENT VIA `COALESCE`, never a bare assignment. „Už mi to neukazovať" is
  // fired again by every later visit that ticks the box, and a second call must not
  // MOVE the timestamp: the column is the answer to "when did this friend first
  // acknowledge it", and an app that rewrites it on every visit stores "just now"
  // forever. It also makes the route safe to retry — the client fires it
  // fire-and-forget and never reads the response.
  db.prepare("UPDATE friends SET explainer_seen_at = COALESCE(explainer_seen_at, datetime('now')) WHERE id = ?")
    .run(req.params.id);

  // Read back rather than echo `datetime('now')`: the stored value is the one the
  // login payloads will publish, and on a second call it is the ORIGINAL one. No
  // `await` sits between the UPDATE and this SELECT, so `instances: 1` plus a
  // synchronous handler make the pair atomic (CLAUDE.md, Auth & boundaries).
  const row = db.prepare('SELECT explainer_seen_at FROM friends WHERE id = ?').get(req.params.id);
  return res.json({ explainer_seen_at: row?.explainer_seen_at ?? null });
});

// Admin: Reset friend password
router.put('/:id/reset-password', requireAdmin, (req, res) => {
  const { password } = req.body;
  const friend = db.prepare('SELECT * FROM friends WHERE id = ?').get(req.params.id);

  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  // ⚠ Type-guard BEFORE `hashPassword` (FUP-T11) — the same rule and the same reason
  // as `setup-credentials` above; requireAdmin bounds the exposure but not the class.
  if (typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'Heslo musí mať aspoň 8 znakov' });
  }

  // ⚠ bcrypt ABOVE the transaction (the IA-T3 invariant — see setup-credentials).
  const passwordHash = hashPassword(password);

  // Set the password AND flag it must be changed: on next login the friend is
  // forced to choose their own password (SEC-A3 migration + forced-change #3).
  //
  // §UC-ML-009 rule 2 — the delete shares the `password_hash` write's transaction.
  // An admin reset is the "this account is being recovered/secured" event, so a link
  // mailed beforehand must not survive it. Conservative hygiene only (see
  // `invalidateLoginTokens`).
  db.transaction(() => {
    db.prepare('UPDATE friends SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(passwordHash, req.params.id);
    invalidateLoginTokens(req.params.id);
  })();
  invalidateFriendSessions(req.params.id);

  res.json({ success: true });
});

// Admin: Set/change friend username
router.put('/:id/admin-username', requireAdmin, (req, res) => {
  const { username } = req.body;
  const friend = db.prepare('SELECT * FROM friends WHERE id = ?').get(req.params.id);

  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  const usernameError = validateUsername(username);
  if (usernameError) {
    return res.status(400).json({ error: usernameError });
  }

  if (isUsernameTaken(username.toLowerCase(), friend.id)) {
    return res.status(409).json({ error: 'Užívateľské meno je už obsadené' });
  }

  // ⚠ NO `invalidateLoginTokens` HERE, DELIBERATELY (09 §UC-ML-009 rule 2, ML-T7 —
  // the FIFTH `invalidateFriendSessions` call site, which the spec's inventory does not
  // name). Rule 2 is scoped to writes of `friends.password_hash`; this route writes
  // `username` and nothing else, so the rationale behind it — "a password change is the
  // 'I have secured my account' event" — simply does not apply. Nor is the link at
  // stake: a magic link is keyed on `friend_id` and anchored on `friends.email`, so a
  // renamed login identifier neither invalidates it nor makes it point anywhere new.
  // The session invalidation below is here for its own, older reason (the credential
  // the friend logs in with just changed), not as a security event.
  //
  // The practical argument runs the same way: a friend whose username an admin just
  // changed is precisely someone who may be locked out, and killing their outstanding
  // recovery link would take away the way back in. Do not "fix" this omission without
  // a spec change.
  db.prepare('UPDATE friends SET username = ? WHERE id = ?').run(username.toLowerCase(), req.params.id);
  invalidateFriendSessions(req.params.id);
  const updated = db.prepare('SELECT * FROM friends WHERE id = ?').get(req.params.id);
  res.json(sanitizeFriend(updated));
});

// Admin: sever a friend's Google link (11 §UC-FC-006).
//
// Support cases: the friend lost the Google account, the wrong account got linked,
// or they are being offboarded. The FRIEND-side link/unlink UX is module 10's
// (§UC-GA-007) — ⚠ that one is a DIFFERENT route on a DIFFERENT auth boundary
// (`DELETE /:id/google-link`, friend-owned). The two are deliberately separate paths
// and must never be multiplexed into one handler: an admin acting on somebody else's
// row and a friend acting on their own are not the same authorization question.
//
// Status codes:
//   404 — no such friend (checked before any write)
//   200 — unlinked, or already unlinked (idempotent, see below)
router.delete('/:id/google', requireAdmin, (req, res) => {
  const friend = db.prepare('SELECT * FROM friends WHERE id = ?').get(req.params.id);
  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  // Already unlinked ⇒ 200, never 409 (the GSO-T5 `DELETE /guest-orders/:id`
  // precedent): a DELETE converges on the requested END STATE, and here that state is
  // simply already current. A double click, a retry or a second admin tab must not be
  // answered with an error nobody can act on. The UPDATE below is itself idempotent,
  // so there is no branch to take — it is written unconditionally.
  //
  // ⚠ THE UPDATE NAMES `google_sub` AND `google_email` ONLY, and the request BODY is
  // NEVER spread into it (the GSO-T5 single-owner-per-flag rule — a body-driven update
  // on a route whose name says "google" would be an arbitrary-column write).
  //
  // ⚠ `google_prompt_dismissed` is DELIBERATELY untouched (module 10 §Resolved
  // decisions #3, restated in 11 §UC-FC-006): the friend switched the "prepojiť Google"
  // prompt off themselves, and an admin support action on the LINK does not get to
  // re-enable the nagging. Their way back is module 10's manual link in the profile
  // modal (§UC-GA-007).
  db.prepare('UPDATE friends SET google_sub = NULL, google_email = NULL WHERE id = ?').run(req.params.id);

  // ⚠ NO `invalidateFriendSessions` HERE, DELIBERATELY. A Google link is a login
  // METHOD, not the session: password auth is untouched by this write, so an existing
  // `friend_sessions` row still points at a credential that works. This is a deliberate
  // asymmetry with `PUT /:id/admin-username` above, which DOES invalidate — a username
  // change orphans the very credential the session was minted against, an unlink does
  // not. Do not "harmonise" the two without a spec change.
  const updated = db.prepare('SELECT * FROM friends WHERE id = ?').get(req.params.id);
  res.json(sanitizeFriend(updated));
});

// ---------------------------------------------------------------------------
// THE STANDING GUEST LINK, ADMIN HALF — 19 §UC-GL-001 as amended by the PO decision of
// 2026-09-19 („Admin powers over standing tokens = YES — read + regenerate"). ADMIN
// only: `requireAdmin` on each route's own line, because `/api/friends` is a MIXED
// mount. Both routes are in `ADMIN_ENDPOINTS` (e2e/tests/api-security.spec.js); the
// HOST's own pair on /api/guest-links/standing is in `FRIEND_IDENTITY_ENDPOINTS`, and
// an admin token is not host identity there, just as a friend Bearer is nothing here.
//
// ONE HELPER, TWO GUARDS: the bodies are `helpers/standing-link.js`
// `standingPayload()` / `regeneratedPayload()`, byte-for-byte the host's shapes, so a
// regenerate from either side keeps the per-cycle links, every sub-order and every
// `order_token` byte-identical (the helper writes ONE column).
//
// ⚠ The admin READ mints lazily too (D1 — the link has no „not created" state): the
// case the PO asked for is a host who cannot reach their own dialog, and a read that
// answered „none yet" would leave the admin nothing to forward. ⚠ Once GL-T6 renders
// this on AdminFriends' friend detail, every detail the admin opens mints that
// friend's token — a GRADUAL BACK-FILL of the admin-browsed population. Recorded for
// GL-T6/PO (learnings 11 §Seams); behaviour deliberately unchanged here.
// ⚠ RULE 1 (19 §UC-GL-001, „Minting requires an ACTIVE host") — enforced in the helper,
// so it holds here too: an INACTIVE friend with NO token is never minted one, by the
// read OR by regenerate — both answer 409 `reason:'inactive_host'`, the per-cycle admin
// CREATE's refusal (guest-links.js), because a fresh token for a deactivated host is a
// URL that 410s for every guest (19 §UC-GL-002 rule 3). An inactive friend WITH a
// token: the read returns it and regenerate ROTATES it — the per-cycle admin
// REGENERATE's precedent: killing a leaked URL of a deactivated host is where
// revocation matters most.
// ⚠ Neither route reads `req.body`. Synchronous (GA-T8).
router.get('/:id/guest-link/standing', requireAdmin, (req, res) => {
  sendStanding(res, standingPayload(req.params.id));
});

router.post('/:id/guest-link/standing/regenerate', requireAdmin, (req, res) => {
  sendStanding(res, regeneratedPayload(req.params.id));
});

// Delete friend (blocked if balance is non-zero) (admin)
router.delete('/:id', requireAdmin, (req, res) => {
  const friend = db.prepare('SELECT * FROM friends WHERE id = ?').get(req.params.id);
  if (!friend) {
    return res.status(404).json({ error: 'Priateľ nebol nájdený' });
  }

  // Check balance
  const balanceResult = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) as balance FROM transactions WHERE friend_id = ?
  `).get(req.params.id);

  // Use small epsilon for floating point comparison
  if (Math.abs(balanceResult.balance) > 0.01) {
    return res.status(400).json({
      error: `Priateľ má nenulový zostatok (${balanceResult.balance.toFixed(2)} EUR). Pred vymazaním vyrovnajte zostatok.`
    });
  }

  // ⚠ `friends.root_friend_id` was added by a bare ALTER TABLE, so it has NO foreign
  // key: deleting a group's root used to leave every member pointing at a row that no
  // longer exists. Such a member belongs to no group and is not unassigned either, so
  // they dropped out of the rewards report entirely — a routine delete silently zeroed
  // their whole reward volume (own kilos and the guest kilos GSO-T9 credits them).
  // `rewards.js` now treats an unresolvable pointer as unassigned as well; this clears
  // the pointer so the broken state is not created in the first place. One
  // transaction: a half-applied delete would leave exactly the dangling rows this
  // prevents.
  const removeFriend = db.transaction(() => {
    db.run('UPDATE friends SET root_friend_id = NULL WHERE root_friend_id = ?', [req.params.id]);
    db.run('DELETE FROM friends WHERE id = ?', [req.params.id]);
  });
  removeFriend();

  res.status(204).send();
});

export default router;
