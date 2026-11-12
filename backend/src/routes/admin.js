import { Router } from 'express';
import db, { hashLoginToken } from '../db/schema.js';
import crypto from 'crypto';
import { requireAdmin, isValidAdminToken } from '../middleware/admin-auth.js';
import { authLimiter } from '../middleware/rate-limit.js';
import { hashPassword as bcryptHash, comparePassword as bcryptCompare } from '../middleware/friend-auth.js';
import { bindValue } from '../helpers/bind-value.js';
import { requireGoogleAuthConfigured, verifyGoogleIdToken } from '../helpers/google-auth.js';
import {
  paymentSettings,
  MAX_CREDITOR_NAME_LENGTH,
  SETTING_IBAN,
  SETTING_REVOLUT,
  SETTING_CREDITOR_NAME,
} from '../helpers/payment.js';
// 21 §UC-WA-012 (WA-T7): the WhatsApp settings page's API — the health proxy reuses the
// ONE reader of the `gorifi-wa` process (WA-T5), the test message the ONE E.164
// normaliser and the ONE `notifications` writer.
import { fetchWaHealth } from '../helpers/wa-health.js';
import { toE164 } from '../helpers/phone.js';
import { insertTestMessage } from '../helpers/outbox.js';

const router = Router();

// Admin passwords are stored as bcrypt (SEC-S1). Pre-existing passwords hashed
// with unsalted SHA-256 are transparently re-hashed to bcrypt on next login.
const ADMIN_MIN_LENGTH = 10;

// Legacy unsalted SHA-256 — only used to verify (and then migrate) old hashes.
const legacySha256 = (password) => crypto.createHash('sha256').update(password).digest('hex');

// True if a stored hash is bcrypt (vs the legacy SHA-256 hex).
const isBcryptHash = (hash) => typeof hash === 'string' && hash.startsWith('$2');

// Verify a plaintext admin password against a stored hash (bcrypt or legacy).
//
// ⚠ THE TYPE GUARD SITS ABOVE THE BRANCH, AND IT HAS TO (FUP-T11). `comparePassword`
// now refuses a non-string itself, which covers the bcrypt branch — but the LEGACY
// SHA-256 branch never touches bcrypt at all: `crypto.createHash().update(value)`
// raises its own `TypeError: The "data" argument must be of type string…`. So a
// guard placed only in the helper would have left every legacy-hashed instance
// still answering 500 with a full stack, on `POST /api/admin/login`, which needs no
// credentials and no precondition — a free remote log-flood (verified: both branches
// throw on `{length:12}`, a number, an array and `true`; only the exception class
// differs). Guarding here closes BOTH branches with one line, for both callers
// (`/login` and `/change-password`'s `currentPassword`).
//
// `false` is the correct answer, not a convenient one: no non-string could ever have
// matched a digest, so this cannot loosen anything. It lands on each caller's
// existing 401 with each caller's existing message — the same message a merely wrong
// password gets, so no new oracle appears on the app's most exposed endpoint.
function verifyAdminPassword(password, storedHash) {
  if (typeof password !== 'string') return false;
  if (isBcryptHash(storedHash)) {
    return bcryptCompare(password, storedHash);
  }
  // Legacy SHA-256: constant-time compare of the hex digests.
  const a = Buffer.from(legacySha256(password));
  const b = Buffer.from(String(storedHash));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ⚠ THE ONE ADMIN SESSION MINT, AND IT IS DELIBERATELY A FUNCTION (10 §UC-GA-011).
//
// The spec says the Google login's mint is "byte-identical to the password login's".
// Sharing the code is what makes that TRUE BY CONSTRUCTION rather than true until
// somebody edits one of two copies: 32 random bytes as hex, one `admin_sessions` row,
// and a bare `{ token }` response at each call site.
//
// ⚠ ONE SESSION PER DEVICE (PO 2026-11-12) — ~~exactly one admin token app-wide~~.
// The old `INSERT OR REPLACE` on one `settings('admin_token')` row meant every login
// logged every other device out (the prod log: the iPhone and the Mac alternating, 22
// logins in 12 days). Now each login ADDS a row; only the SHA-256 of the token is
// stored. A logout ends only its own row; an admin password change ends ALL of them.
// 60 days (PO 2026-11-12), a FIXED expiry — not sliding: a stolen token dies on
// schedule however much it is used.
const ADMIN_SESSION_MS = 60 * 24 * 60 * 60 * 1000;

function mintAdminToken() {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  db.transaction(() => {
    // Housekeeping on the write path: expired rows open nothing, but nothing else
    // would ever delete them.
    db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(now);
    db.prepare('INSERT INTO admin_sessions (token_hash, expires_at) VALUES (?, ?)')
      .run(hashLoginToken(token), now + ADMIN_SESSION_MS);
  })();
  return token;
}

// Every admin session, every device — after an admin password change.
function endAllAdminSessions() {
  db.prepare('DELETE FROM admin_sessions').run();
}

// ═════════════════════════════════════════════════════════════════════════════
// 10 §UC-GA-010 — the admin Google allowlist (settings key `admin_google_subs`)
// ═════════════════════════════════════════════════════════════════════════════
//
// A JSON array of `{ sub, email, added_at }`. Empty or absent ⇒ nobody logs into the
// admin portal via Google, and `POST /google-login` below always 401s.
//
// ⚠ `sub` is the ONLY identity key (01 §Auth extensions) and it NEVER leaves the
// server: `publicAllowlist()` is the single projection every response goes through.
// The e-mail is the display AND the deletion handle, which is why an identity with no
// VERIFIED address is refused at the door (see the POST) — an entry that cannot be
// named cannot be revoked, and an admin ACL with no way out is worse than a missing
// feature.
const ADMIN_GOOGLE_SUBS_KEY = 'admin_google_subs';
const ADMIN_GOOGLE_SUBS_CORRUPT_KEY = 'admin_google_subs_corrupt';
const CORRUPT_EXCERPT = 200;
const corruptExcerpt = (value) => JSON.stringify(String(value).slice(0, CORRUPT_EXCERPT));
const ADMIN_GOOGLE_DENIED = 'Tento Google účet nemá prístup do administrácie';
const ADMIN_GOOGLE_NO_EMAIL = 'Tento Google účet nemá overenú e-mailovú adresu, nedá sa pridať do zoznamu';
const ADMIN_GOOGLE_EMAIL_TAKEN = 'Tento e-mail už v zozname patrí inému Google účtu. Najprv odoberte pôvodný záznam.';

// ⚠ FAILS CLOSED AND FAILS QUIET. A hand-edited or truncated settings value must not
// 500 the admin settings page (the operator's only route back to a working state), and
// it must certainly not grant anybody anything — an unreadable ACL is an EMPTY ACL.
// Malformed individual entries are dropped for the same reason: an entry with no `sub`
// can never match a login, and an entry with no `email` can never be deleted.
function readAdminGoogleSubs() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(ADMIN_GOOGLE_SUBS_KEY);
  if (!row || typeof row.value !== 'string' || !row.value.trim()) return [];
  let parsed;
  try {
    parsed = JSON.parse(row.value);
  } catch (e) {
    // ⚠ BOUNDED EXCERPT, never the whole blob (the FUP-T3/FUP-T7 log rule). This line
    // runs on EVERY read of a corrupt value — i.e. on every settings-page load — so an
    // unbounded dump would be its own log flood. The full value stays recoverable from
    // the database, and `writeAdminGoogleSubs` parks it before anything overwrites it.
    console.error(`[admin] admin_google_subs is not valid JSON — treating the allowlist as EMPTY. value[0..${CORRUPT_EXCERPT}] of ${row.value.length} chars: ${corruptExcerpt(row.value)}`);
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry) =>
    entry && typeof entry === 'object'
    && typeof entry.sub === 'string' && entry.sub
    && typeof entry.email === 'string' && entry.email
  ).map((entry) => ({
    sub: entry.sub,
    email: entry.email,
    added_at: typeof entry.added_at === 'string' ? entry.added_at : null,
  }));
}

// ⚠ FUP-T19 item 2 — PARK AN UNSALVAGEABLE ALLOWLIST BEFORE OVERWRITING IT.
// `readAdminGoogleSubs` above fails closed on a value it cannot read, which is right,
// but the next successful write used to `INSERT OR REPLACE` straight over the original
// — destroying entries a human could still have salvaged from truncated JSON. The raw
// value is therefore copied, BYTE FOR BYTE, to a sibling settings key first. `settings`
// is a key-value table (`db/schema.js`: `key TEXT PRIMARY KEY, value TEXT NOT NULL`),
// so this needs no migration and no new column.
//
// ⚠ THE LINE BETWEEN "corrupt" AND "merely partly malformed", and it is deliberate:
// TRUE only when the read discards the value WHOLE (JSON.parse throws, or the result is
// not an array). A well-formed ARRAY whose individual members are dropped by the read's
// filter is NOT parked — the read salvaged everything salvageable and SHOWED it to the
// admin, so the write that follows is a decision taken over what they saw, not a silent
// loss. Parking those too would file a "corruption" on ordinary edits and the slot
// would stop meaning anything.
function isUnreadableAllowlist(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    return !Array.isArray(JSON.parse(value));
  } catch (e) {
    return true;
  }
}

function writeAdminGoogleSubs(entries) {
  const current = db.prepare('SELECT value FROM settings WHERE key = ?').get(ADMIN_GOOGLE_SUBS_KEY);
  if (current && isUnreadableAllowlist(current.value)) {
    const parked = db.prepare('SELECT value FROM settings WHERE key = ?').get(ADMIN_GOOGLE_SUBS_CORRUPT_KEY);
    if (parked) {
      // ⚠ NEVER CLOBBER THE PARKED COPY. The slot is a HUMAN RECOVERY slot and holds the
      // OLDEST unsalvageable value: a second corruption arriving while the first is
      // still parked means nobody has looked at it yet, so overwriting would destroy
      // the only salvageable copy — exactly what this feature exists to prevent. The
      // newer value is logged (bounded) and dropped. Clearing the slot is a human's
      // decision, taken in the database once the entries have been recovered.
      console.error(`[admin] admin_google_subs is corrupt again, but ${ADMIN_GOOGLE_SUBS_CORRUPT_KEY} is already holding an earlier copy — KEEPING the earlier one and dropping this value: ${corruptExcerpt(current.value)}`);
    } else {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
        ADMIN_GOOGLE_SUBS_CORRUPT_KEY,
        current.value
      );
      console.error(`[admin] admin_google_subs was unreadable and is about to be overwritten — the raw value is parked under ${ADMIN_GOOGLE_SUBS_CORRUPT_KEY} (${current.value.length} chars): ${corruptExcerpt(current.value)}`);
    }
  }
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
    ADMIN_GOOGLE_SUBS_KEY,
    JSON.stringify(entries)
  );
  // ⚠ NOTHING MAY FOLLOW THIS WRITE. Both callers run this inside a `db.transaction`,
  // and the `console.error` lines above have already claimed the park happened — a
  // statement added here that throws would roll the parked row back while the log still
  // says it was saved, i.e. the one state this feature exists to make impossible.
}

// ⚠ THE STRIP (§UC-GA-010, the module-11 strip rule extended to admin subs). EVERY
// response that carries the allowlist goes through this one projection — GET, POST and
// DELETE alike — so `google-auth.spec.js`'s raw-text `/"sub"/` pin covers all three and
// a future `res.json({ entries })` on the raw array fails loudly.
function publicAllowlist(entries) {
  return entries.map((entry) => ({ email: entry.email, added_at: entry.added_at }));
}

// GET /api/admin/google-allowlist — who may enter with Google.
//
// ⚠ NO Google config guard, deliberately. Reading (and, below, REVOKING) the ACL is
// pure settings work with no outbound dependency; gating it on `GOOGLE_CLIENT_ID`
// would mean an operator who unsets the env can no longer see — or remove — the
// entries that are already there.
router.get('/google-allowlist', requireAdmin, (req, res) => {
  res.json({ entries: publicAllowlist(readAdminGoogleSubs()) });
});

// POST /api/admin/google-allowlist — body `{ id_token }`.
//
// ⚠ THE ADMIN PROVES POSSESSION OF THE ACCOUNT BEING ADDED. There is no hand-typed
// identity anywhere in this feature and there must never be one: 01's "e-mails
// confirmed at link time" means the `sub` comes out of a verified ID token, never out
// of a form, and matching is never done on an e-mail address.
//
// ⚠ GUARD ORDER — `requireAdmin` BEFORE `authLimiter`, unlike the two public login
// routes. §UC-GA-013 puts this endpoint on `authLimiter` because it accepts an ID
// token; running the ownership guard first means an ANONYMOUS caller cannot spend the
// office's shared 20/window bucket (which would lock the admin out of password login
// from the same NAT), and it keeps `api-security.spec.js`'s anonymous sweep answering
// 401 rather than an occasional 429.
router.post('/google-allowlist', requireAdmin, authLimiter, async (req, res) => {
  // ⚠ THE MODULE-10 async WRAPPER (GA-T4's pattern, inherited verbatim). Express 4
  // does not forward a rejected handler promise to the error middleware and the
  // process runs under Node 20's default `--unhandled-rejections=throw`, so a throw
  // anywhere after the `await` would leave the client with no response AND kill the
  // process. No attacker-reachable throw exists today; the wrapper is here because
  // that is a property of this code, not of the route.
  try {
    const notConfigured = requireGoogleAuthConfigured();
    if (notConfigured) {
      return res.status(notConfigured.status).json({ error: notConfigured.error });
    }

    // ⚠ network I/O — MUST stay outside any db.transaction (helpers/google-auth.js,
    // the IA-T3 structural rule). It is also the ONLY `await` in this handler, which
    // is what the read-modify-write below depends on — see the note there.
    // ⚠ The result is ALWAYS TRUTHY — branch on `.error`, never on falsiness.
    const v = await verifyGoogleIdToken(req.body?.id_token);
    if (v.error) {
      return res.status(v.status).json({ error: v.error, ...(v.field && { field: v.field }) });
    }

    // §UC-GA-002: `email` survives verification only when `email_verified` is true.
    // §UC-GA-010 makes that address the deletion handle, so an entry without one would
    // be permanently unrevokable through this API — refuse the ADD instead.
    if (!v.identity.email) {
      return res.status(400).json({ error: ADMIN_GOOGLE_NO_EMAIL, field: 'email' });
    }

    // ⚠⚠ READ-MODIFY-WRITE, AND THE `await` IS ABOVE IT ON PURPOSE (the GA-T8 lesson).
    // The whole allowlist is ONE settings row, so "read it, change it, write it back"
    // is exactly the shape that loses a concurrent write. The repo's standing
    // `instances: 1` safety argument only holds while the check and the write are in
    // ONE SYNCHRONOUS RUN — an `await` between them yields the event loop and two
    // interleaved adds would silently drop one. There is deliberately NO await below
    // this line, and the whole sequence additionally runs inside a transaction so the
    // read and the write cannot be separated at the SQLite level either.
    const result = db.transaction(() => {
      const current = readAdminGoogleSubs();
      const existing = current.findIndex((entry) => entry.sub === v.identity.sub);

      // ⚠ ONE E-MAIL, ONE ENTRY — because the e-mail is the DELETION HANDLE and
      // nothing else is. `sub` is the identity key, so two subs CAN legitimately carry
      // the same address (a Workspace address freed by a deleted account and later
      // reassigned). Storing both would leave the list showing two rows an admin
      // cannot tell apart and `DELETE { email }` removing BOTH, with no way to remove
      // one — an access-control list that misrepresents its own state and a removal
      // that is not what was asked for. Refusing costs one 409 with an obvious remedy
      // (revoke the stale row first); accepting is unrecoverable through the API.
      // ⚠ Scoped to a DIFFERENT sub, so the same account re-adding its own address is
      // still the idempotent 200 below.
      if (current.some((entry) => entry.email === v.identity.email && entry.sub !== v.identity.sub)) {
        // Nothing is written — a transaction that only reads.
        return { conflict: true };
      }

      if (existing >= 0) {
        // Duplicate `sub` ⇒ idempotent 200 (§UC-GA-010): the same person, possibly a
        // newer e-mail. `added_at` stays put — it is the same entry, not a new one.
        current[existing] = { ...current[existing], email: v.identity.email };
      } else {
        current.push({ sub: v.identity.sub, email: v.identity.email, added_at: new Date().toISOString() });
      }
      writeAdminGoogleSubs(current);
      return { entries: current };
    })();

    if (result.conflict) {
      // Names only the address the admin just signed in with — which they already
      // know — and nothing about the identity that holds it. No `sub`, as everywhere.
      return res.status(409).json({ error: ADMIN_GOOGLE_EMAIL_TAKEN, field: 'email' });
    }

    return res.json({ entries: publicAllowlist(result.entries) });
  } catch (e) {
    // The token is never logged (it is a live credential) — `e.message` only, the
    // FUP-T3/FUP-T7 bounded-log rule.
    console.error(`[admin] google allowlist add failed: ${String(e?.message || e).slice(0, 300)}`);
    return res.status(500).json({ error: 'Účet sa nepodarilo pridať' });
  }
});

// DELETE /api/admin/google-allowlist — body `{ email }`.
//
// ⚠ REMOVING THE LAST ENTRY IS ALLOWED, and there is no "you would lock yourself out"
// guard by design: password auth is the PERMANENT backup (brief item 3), so Google
// lockout is recoverable. A guard here would be protecting against a state the design
// deliberately permits.
//
// Fully synchronous — no verification, no `await`, so the read-modify-write is atomic
// in-process by construction. No Google config guard either: revocation must never
// depend on an outbound service being configured or reachable.
router.delete('/google-allowlist', requireAdmin, (req, res) => {
  const email = req.body?.email;
  // The FUP-T13/T15 family: `{ email: {} }` must be a 400, never a 500 and never a
  // silent no-op that reads as a successful removal.
  if (typeof email !== 'string' || !email.trim()) {
    return res.status(400).json({ error: 'E-mailová adresa je povinná', field: 'email' });
  }
  const wanted = email.trim();

  const entries = db.transaction(() => {
    const kept = readAdminGoogleSubs().filter((entry) => entry.email !== wanted);
    writeAdminGoogleSubs(kept);
    return kept;
  })();

  // 200 whether or not anything matched (§UC-GA-010: idempotent when absent) — the
  // caller asked for a state, and that state now holds.
  res.json({ entries: publicAllowlist(entries) });
});

// POST /api/admin/google-login — PUBLIC (§UC-GA-013 obligation 1), `authLimiter`.
//
// ⚠ THIS ROUTE MUST NEVER JOIN `ADMIN_ENDPOINTS`: an anonymous caller has to reach the
// handler, or nobody could ever log in with it. Its 401 is the ALLOWLIST's message,
// which is what distinguishes "the handler refused you" from `requireAdmin`'s
// "Neautorizovaný prístup".
//
// ⚠ NO AUTH-MODE DEPENDENCY, and that is not an oversight. `auth_mode` governs the
// FRIEND surface only — resolved decision #2 (Google login is modern-mode only) is
// about friends, whose legacy alternative is a SHARED password with no per-person
// identity for Google to be an alternative credential for. The admin has always had a
// personal credential, so the flip is irrelevant here. Do NOT copy `friends.js`'s mode
// gate into this handler.
router.post('/google-login', authLimiter, async (req, res) => {
  try {
    const notConfigured = requireGoogleAuthConfigured();
    if (notConfigured) {
      return res.status(notConfigured.status).json({ error: notConfigured.error });
    }

    // ⚠ network I/O — MUST stay outside any db.transaction (helpers/google-auth.js).
    // 400 for a malformed token, 401 for one that does not verify, 503 for a Google
    // OUTAGE — an outage must never read as "wrong credentials".
    const v = await verifyGoogleIdToken(req.body?.id_token);
    if (v.error) {
      return res.status(v.status).json({ error: v.error, ...(v.field && { field: v.field }) });
    }

    // The `sub`, never the e-mail (01 §Auth extensions). An empty/absent allowlist
    // matches nothing, which is exactly why emptying it is a safe operation.
    const allowed = readAdminGoogleSubs().some((entry) => entry.sub === v.identity.sub);
    if (!allowed) {
      // One sentence, naming nobody: this 401 must not become a directory of who IS
      // allowed in.
      return res.status(401).json({ error: ADMIN_GOOGLE_DENIED });
    }

    // No new session machinery, no allowlist mutation, no settings write beyond the
    // token itself (§UC-GA-011).
    return res.json({ token: mintAdminToken() });
  } catch (e) {
    console.error(`[admin] google login failed: ${String(e?.message || e).slice(0, 300)}`);
    return res.status(500).json({ error: 'Prihlásenie zlyhalo' });
  }
});

// Check if admin password is set
router.get('/setup-status', (req, res) => {
  const setting = db.prepare("SELECT * FROM settings WHERE key = 'admin_password'").get();
  res.json({ isSetup: !!setting });
});

// Initial setup - set admin password
router.post('/setup', (req, res) => {
  const { password } = req.body;

  if (!password || password.length < ADMIN_MIN_LENGTH) {
    return res.status(400).json({ error: `Heslo musí mať aspoň ${ADMIN_MIN_LENGTH} znakov` });
  }

  // Check if already set up
  const existing = db.prepare("SELECT * FROM settings WHERE key = 'admin_password'").get();
  if (existing) {
    return res.status(400).json({ error: 'Admin uz je nastaveny' });
  }

  const hashedPassword = bcryptHash(password);
  db.prepare("INSERT INTO settings (key, value) VALUES ('admin_password', ?)").run(hashedPassword);

  res.json({ success: true, message: 'Admin heslo bolo nastavene' });
});

// Login (rate-limited against brute force)
router.post('/login', authLimiter, (req, res) => {
  const { password } = req.body;

  if (!password) {
    return res.status(400).json({ error: 'Heslo je povinne' });
  }

  const setting = db.prepare("SELECT * FROM settings WHERE key = 'admin_password'").get();

  if (!setting) {
    return res.status(400).json({ error: 'Admin nie je nastaveny' });
  }

  if (!verifyAdminPassword(password, setting.value)) {
    return res.status(401).json({ error: 'Nespravne heslo' });
  }

  // Transparent migration: upgrade a legacy SHA-256 hash to bcrypt on success.
  if (!isBcryptHash(setting.value)) {
    db.prepare("UPDATE settings SET value = ? WHERE key = 'admin_password'").run(bcryptHash(password));
  }

  // A new session for THIS device (32 random bytes, 60-day expiry, one
  // `admin_sessions` row). ⚠ `mintAdminToken()` is shared with `POST /google-login` (10 §UC-GA-011),
  // which is what makes "the Google mint is byte-identical to the password mint" true
  // by construction instead of true until one of two copies is edited.
  res.json({ token: mintAdminToken() });
});

// Verify token
// ⚠ Through `isValidAdminToken` — the SAME check `requireAdmin` makes — so „verify
// says valid" and „the routes accept it" cannot drift (it used to re-parse the old
// settings row by hand).
router.post('/verify', (req, res) => {
  if (isValidAdminToken(req.body?.token)) {
    return res.json({ valid: true });
  }
  res.status(401).json({ valid: false });
});

// Logout — PUBLIC, and DELIBERATELY NOT `requireAdmin` (FUP-T19).
//
// ⚠ WHY IT IS NOT IN `ADMIN_ENDPOINTS` (`e2e/tests/api-security.spec.js`). That sweep
// asserts 401-without-a-token and every new admin route joins it; this route answers an
// idempotent 200 to everybody, so listing it there would pin the OPPOSITE of its
// contract. The omission is a decision, recorded here because the sweep's next reader
// would otherwise read it as an oversight. What this route must never do is the
// effect, not the status code — and that IS pinned, in the two `FUP-T19` describes at
// the bottom of `api-security.spec.js`.
//
// ⚠ WHAT WAS WRONG BEFORE. There was ONE `admin_token` row app-wide (one row PER
// DEVICE since 2026-11-12, `admin_sessions`), and this handler deleted it unconditionally: any anonymous caller could end the admin's session, and a
// loop of anonymous POSTs could keep the admin permanently logged out — indistinguish-
// able from a bug. It leaks nothing and grants nothing; it is an unauthenticated DENIAL
// of the admin surface. The fix is to delete only for the holder of the CURRENT token.
//
// ⚠ WHY NOT A 401 FOR EVERYONE ELSE. FOUR admin views carry the same three-line
// `logout()` (`AdminDashboard.vue:173`, `AdminFriends.vue:279`, `AdminCatalog.vue:812`,
// `AdminBakeryProducts.vue:193`) and NOT ONE of them has a try/catch, while `api.js`'s
// `request()` THROWS on a non-ok response — a 401 would abort before
// `localStorage.removeItem('adminToken')` and before the redirect, leaving an admin
// holding a stale token stuck on a dead dashboard with no way out. Stale tokens ~~are routine since module 10: `POST /google-login` mints
// and ROTATES the same single row~~ still happen — an expired session, or every device
// after an admin password change — and a browser holding one is exactly this case. An idempotent 200 (the GSO-T5 convergence idiom, as on the
// guest DELETE) closes the denial AND lets that client finish its own cleanup.
//
// ⚠ NO RATE LIMITER, AND THAT IS A DECISION — do not "fix" it in. `authLimiter` is a
// per-IP bucket SHARED with `/login` and `/google-login`, so a flood of anonymous
// logouts would spend the office's shared NAT budget and lock the admin out of LOGGING
// IN: the failure mode the five-bucket split exists to prevent, and the exact inversion
// of the denial this route was fixed for. A sixth bucket buys nothing either — without
// the current token the handler is a pure no-op that does strictly less work than
// before, and it answers byte-identically either way, so there is no oracle to meter.
//
// The token is read the same way `requireAdmin` reads it — the `X-Admin-Token` header,
// via the SAME `isValidAdminToken` (expiry check included) — so the two cannot drift.
// Nothing is read from the body: `api.js` already attaches the header on every call, so
// this is a frontend-free change, and a route that binds no body cannot be broken by an
// unbindable body shape.
//
// ⚠ PO 2026-11-12: it ends ONLY the caller's own `admin_sessions` row — the other
// devices stay logged in. A token that is not live deletes nothing (same 200).
router.post('/logout', (req, res) => {
  const token = req.headers['x-admin-token'];
  if (isValidAdminToken(token)) {
    db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(hashLoginToken(token));
  }
  res.json({ success: true });
});

// ── 21 §UC-WA-012 (WA-T7): the two WhatsApp settings ────────────────────────────────
// Both rows are seeded at boot by `db/schema.js` (WA-T1): `whatsapp_paused` '0'|'1' —
// re-read by the `gorifi-wa` process every poll (it READS settings, never writes them) —
// and `whatsapp_test_phone`, where the test message goes, STORED AS ENTERED (normalised
// only at use, by `toE164()` in `POST /whatsapp/test`). This file is their one writer.
const SETTING_WA_PAUSED = 'whatsapp_paused';
const SETTING_WA_TEST_PHONE = 'whatsapp_test_phone';
const MAX_WA_TEST_PHONE_LENGTH = 32;

function readSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
}

// The two fields as `GET /settings` publishes them (and the PUT echoes, read back).
// `paused` is fail-OPEN on a missing/odd row ('1' is the only „paused"), matching the
// process, which treats anything but '1' as running.
function whatsappSettings() {
  return {
    whatsappPaused: readSetting(SETTING_WA_PAUSED) === '1',
    whatsappTestPhone: readSetting(SETTING_WA_TEST_PHONE) || '',
  };
}

// STRICT boolean, the module-21 vocabulary (`true`/`false`/`1`/`0` — 21 §UC-WA-003,
// `routes/notifications.js strictBool`). Anything else ⇒ `null` ⇒ the caller's 400.
function strictBool(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return null;
}

// Validates the two WhatsApp fields of a `PUT /settings` body BEFORE any write in that
// handler. ⇒ `{ error }` (a 400 body) or `{ paused?: '0'|'1', testPhone?: string }`.
//
// ⚠ STRICTER THAN FUP-T13's `bindValue` SKIP, deliberately: the older fields treat an
// unbindable value as ABSENT (200, nothing written) because a silent write there could
// blank a live credential. These two are new, have no legacy caller to keep happy, and a
// silent 200 on `whatsappPaused: 'yes'` would tell the admin the bot was paused while it
// keeps sending — so a PRESENT key that is not the right shape is a 400. `undefined`
// (absent) still means „leave it alone"; `null` clears the test phone (the FUP-T13
// meaning of an explicit null) but is NOT a boolean.
function validateWhatsappSettings(body) {
  const out = {};
  if (body.whatsappPaused !== undefined) {
    const v = strictBool(body.whatsappPaused);
    if (v === null) {
      return { error: { error: 'Neplatná hodnota pozastavenia odosielania', field: 'whatsappPaused', reason: 'invalid_value' } };
    }
    out.paused = v ? '1' : '0';
  }
  if (body.whatsappTestPhone !== undefined) {
    const v = body.whatsappTestPhone;
    if (v !== null && typeof v !== 'string') {
      return { error: { error: 'Testovacie číslo musí byť text', field: 'whatsappTestPhone', reason: 'invalid_value' } };
    }
    if (typeof v === 'string' && v.length > MAX_WA_TEST_PHONE_LENGTH) {
      return {
        error: {
          error: `Testovacie číslo môže mať najviac ${MAX_WA_TEST_PHONE_LENGTH} znakov`,
          field: 'whatsappTestPhone', reason: 'too_long',
        },
      };
    }
    out.testPhone = v === null ? '' : v;
  }
  return out;
}

// Get admin settings (friends_password, etc.) — admin only (returns secrets)
router.get('/settings', requireAdmin, (req, res) => {
  const friendsPassword = db.prepare("SELECT value FROM settings WHERE key = 'friends_password'").get();
  // 15 §UC-PL-001: the payment keys are read through the ONE reader, never here.
  const payment = paymentSettings();
  const authMode = db.prepare("SELECT value FROM settings WHERE key = 'auth_mode'").get();

  res.json({
    friendsPassword: friendsPassword?.value || '',
    paymentIban: payment.iban,
    paymentRevolutUsername: payment.revolut_username,
    paymentCreditorName: payment.creditor_name,
    authMode: authMode?.value || 'legacy',
    ...whatsappSettings()
  });
});

// Public payment settings (no auth required)
//
// ⚠ DELIBERATELY UNGUARDED, and it must stay that way: every friend and guest payment
// screen reads the IBAN / Revolut handle from here while authenticated as nobody, which
// is why `api-security.spec.js` lists it among the PUBLIC endpoints and NOT in
// `ADMIN_ENDPOINTS`. 15 §UC-PL-002 adds the creditor name to it on purpose — a bank
// transfer shows the account holder's name to the payer by definition, so it is not a
// disclosure. Nothing else from `/settings` (the shared password, the auth mode) may
// ever join this payload.
router.get('/payment-settings', (req, res) => {
  const payment = paymentSettings();

  res.json({
    paymentIban: payment.iban,
    paymentRevolutUsername: payment.revolut_username,
    paymentCreditorName: payment.creditor_name
  });
});

// Update admin settings — admin only (can change friends password + payment IBAN)
router.put('/settings', requireAdmin, (req, res) => {
  // ⚠ FUP-T13 — THE MOST DANGEROUS COERCION IN THAT ROW, which is why the guard is
  // `bindValue` and not a `|| ''` tidy-up. All three go straight into an
  // INSERT OR REPLACE, so `{}` / `true` / an array was a 500 + stack — but mapping
  // them to `''` instead would have answered a clean 200 while BLANKING THE FRIENDS
  // PASSWORD for the whole instance, a live credential, with nothing in the status to
  // show for it. Unbindable ⇒ `undefined` ⇒ the `!== undefined` gate below skips the
  // write entirely and the stored setting survives. The response still echoes
  // `x || ''`, which is exactly what it already answered for an ABSENT field, so that
  // line needs no change. `authMode` is allow-listed below and is not bound raw.
  const friendsPassword = bindValue(req.body.friendsPassword);
  const paymentIban = bindValue(req.body.paymentIban);
  const paymentRevolutUsername = bindValue(req.body.paymentRevolutUsername);
  // 15 §UC-PL-002 — the creditor name, bound exactly like the two keys above, then
  // trimmed. ⚠ `.trim()` ONLY on a string: `bindValue` also lets a finite NUMBER
  // through (as it does for the IBAN), and calling a string method on one is the
  // FUP-T12 class of 500 this route is already hardened against.
  let paymentCreditorName = bindValue(req.body.paymentCreditorName);
  if (typeof paymentCreditorName === 'string') paymentCreditorName = paymentCreditorName.trim();
  // ⚠ LENGTH IS THE ONLY RULE HERE — deliberately, matching the IBAN and the Revolut
  // handle beside it. There is NO control-character, newline or inner-whitespace policy,
  // so PL-T3, which puts this value into the PayMe `CN=` QUERY PARAMETER and into the
  // bysquare beneficiary name, owns the ENCODING: `encodeURIComponent` on the way into a
  // link, never raw interpolation into a URL string. `&`, `#`, `%`, `+` and a newline in
  // a person's name are all storable today and must stay harmless downstream.

  // ⚠ THE BOUND IS CHECKED BEFORE ANY WRITE IN THIS HANDLER, so a refused creditor name
  // leaves the WHOLE request unwritten — an admin who over-typed one field must not
  // discover that the IBAN in the same form was saved and the name was not.
  // `String()` is safe here: after `bindValue` the value is a string, a finite number,
  // `null` or `undefined` — never an object with a hostile `toString`.
  if (
    paymentCreditorName !== undefined
    && paymentCreditorName !== null
    && String(paymentCreditorName).length > MAX_CREDITOR_NAME_LENGTH
  ) {
    return res.status(400).json({ error: `Meno príjemcu môže mať najviac ${MAX_CREDITOR_NAME_LENGTH} znakov` });
  }
  // WA-T7: the two WhatsApp fields, also validated before ANY write in this handler.
  const wa = validateWhatsappSettings(req.body || {});
  if (wa.error) return res.status(400).json(wa.error);

  if (friendsPassword !== undefined) {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('friends_password', ?)").run(friendsPassword || '');
  }
  if (paymentIban !== undefined) {
    // ⚠ The key comes from `helpers/payment.js`, the same constant `paymentSettings()`
    // reads with: a write key that drifted from the read key would store a setting
    // nothing ever reads back, and only a full round-trip would notice.
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(SETTING_IBAN, paymentIban || '');
  }
  if (paymentRevolutUsername !== undefined) {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(SETTING_REVOLUT, paymentRevolutUsername || '');
  }
  if (paymentCreditorName !== undefined) {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(SETTING_CREDITOR_NAME, paymentCreditorName || '');
  }
  if (req.body.authMode !== undefined) {
    const validModes = ['legacy', 'transition', 'modern'];
    const mode = validModes.includes(req.body.authMode) ? req.body.authMode : 'legacy';
    const previousMode = db.prepare("SELECT value FROM settings WHERE key = 'auth_mode'").get();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auth_mode', ?)").run(mode);
    // Invalidate all friend sessions on mode change to force re-login
    if (previousMode?.value !== mode) {
      db.prepare('DELETE FROM friend_sessions').run();
    }
  }
  if (wa.paused !== undefined) {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(SETTING_WA_PAUSED, wa.paused);
  }
  if (wa.testPhone !== undefined) {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(SETTING_WA_TEST_PHONE, wa.testPhone);
  }

  const currentAuthMode = db.prepare("SELECT value FROM settings WHERE key = 'auth_mode'").get();
  res.json({
    success: true,
    friendsPassword: friendsPassword || '',
    paymentIban: paymentIban || '',
    paymentRevolutUsername: paymentRevolutUsername || '',
    paymentCreditorName: paymentCreditorName || '',
    authMode: currentAuthMode?.value || 'legacy',
    // WA-T7: READ BACK (both are always present, written or not — the page re-seeds from it).
    ...whatsappSettings()
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 21 §UC-WA-012 (WA-T7) — the WhatsApp settings page's two routes. Both `requireAdmin`
// per route (this router is a MIXED mount) and both in `ADMIN_ENDPOINTS`
// (e2e/tests/api-security.spec.js). The `gorifi-wa` process's own `/health` is
// loopback-only and is not an app route.
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/admin/whatsapp/health — the PROXY of the process's health.
//
//   ⇒ 200 ALWAYS. `{ reachable: false, opt_in, paused }` when the process cannot be
//     read (refused / 2 s timeout / non-200 / non-object JSON — `fetchWaHealth()` owns
//     that list), else `{ ...health, reachable: true, opt_in, paused }`.
//   • `opt_in` = 21 §UC-WA-003's count over ACTIVE friends, `paused` = the SETTING —
//     both are the DATABASE's facts, so they are answered on BOTH branches (the page's
//     Tempo card and pause button need them while the process is down — an ADDITION to
//     the spec's bare `{ reachable: false }`, learnings 15 §WA-T7) and they are spread
//     LAST, so a process that echoes `reachable`/`opt_in`/`paused` can never override
//     the API's own answer.
//   • ⚠ The body carries the pairing QR while `state = 'qr'` — a CREDENTIAL. Nothing
//     here logs it (no console call at all on this path; `fetchWaHealth()` never logs)
//     and `Cache-Control: no-store` keeps it out of every cache.
//   • ⚠ ASYNC: the `await` sits BEFORE the two reads and nothing here writes, so there
//     is no check-then-write to break (GA-T8).
router.get('/whatsapp/health', requireAdmin, async (req, res) => {
  const health = await fetchWaHealth();
  let local;
  try {
    const counts = db.prepare(
      'SELECT COALESCE(SUM(whatsapp_opt_in = 1), 0) AS on_count, COUNT(*) AS total FROM friends WHERE active = 1'
    ).get();
    local = {
      opt_in: { on: Number(counts.on_count) || 0, total: Number(counts.total) || 0 },
      paused: whatsappSettings().whatsappPaused,
    };
  } catch (e) {
    // Never throws into the handler (§UC-WA-012): an unreadable count is a zero.
    local = { opt_in: { on: 0, total: 0 }, paused: false };
  }
  res.set('Cache-Control', 'no-store');
  if (health.reachable !== true) {
    return res.json({ reachable: false, ...local });
  }
  res.json({ ...health, reachable: true, ...local });
});

// POST /api/admin/whatsapp/test — ONE `released` WhatsApp row to the SAVED test phone.
//
//   • No body: the number is the stored `whatsapp_test_phone` (the page's button is
//     disabled until one is SAVED), normalised here by `toE164()`; NULL (blank, garbage,
//     too short) ⇒ 400 `invalid_test_phone`.
//   • A `'test'` row still `released` ⇒ 409 `test_pending` + its `id` (the admin is one
//     person; the WA process drains it — or, while the bot is not connected, the
//     composer's hand tick `PATCH /api/notifications/:id/manual-sent` finalises it).
//   • ⇒ 201 with the row read back. Synchronous (the pending check and the INSERT are
//     one transaction in `helpers/outbox.js insertTestMessage()`).
router.post('/whatsapp/test', requireAdmin, (req, res) => {
  const phoneE164 = toE164(readSetting(SETTING_WA_TEST_PHONE));
  if (!phoneE164) {
    return res.status(400).json({
      error: 'Testovacie číslo nie je platné telefónne číslo — uložte ho v tvare 0905 123 456 alebo +421 905 123 456',
      field: 'whatsappTestPhone', reason: 'invalid_test_phone',
    });
  }
  const result = insertTestMessage({ phoneE164 });
  if (result.refused) {
    return res.status(409).json({
      error: 'Predchádzajúca testovacia správa ešte nebola odoslaná',
      reason: result.refused, id: result.id,
    });
  }
  const row = db.prepare(`
    SELECT id, channel, template_key, segment_key, recipient_kind, recipient_id, phone_e164, body, status,
           cycle_id, order_id, guest_order_id, created_at, released_at, sent_at, sent_via, error
      FROM notifications WHERE id = ?
  `).get(result.id);
  res.status(201).json(row);
});

// Change password (requires valid admin session AND current password)
router.post('/change-password', requireAdmin, (req, res) => {
  const { currentPassword, newPassword } = req.body;

  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Obe hesla su povinne' });
  }

  // ⚠ Type-guard BEFORE `bcryptHash` (FUP-T11), the HASH half of the split — see the
  // note on `hashPassword` in `middleware/friend-auth.js` for why this cannot live in
  // the helper the way the compare guard does. `newPassword.length < ADMIN_MIN_LENGTH`
  // read `.length` off whatever the body carried, so `{"newPassword":{"length":12}}`
  // cleared it — and so did a number and `true`, whose `.length` is `undefined` and
  // `undefined < 10` is `false`. All three reached `bcrypt.hashSync`, which throws
  // `Illegal arguments` ⇒ 500 plus a stack log for a malformed body. `currentPassword`
  // is already handled one branch below, by `verifyAdminPassword`'s own guard.
  // Nothing is loosened: the status and the message are unchanged, a short string
  // still 400s here, an empty/absent one still 400s with 'Obe hesla su povinne'
  // above, and a valid one still changes the password — only non-strings move
  // 500 → 400.
  if (typeof newPassword !== 'string' || newPassword.length < ADMIN_MIN_LENGTH) {
    return res.status(400).json({ error: `Nové heslo musí mať aspoň ${ADMIN_MIN_LENGTH} znakov` });
  }

  const setting = db.prepare("SELECT * FROM settings WHERE key = 'admin_password'").get();

  if (!setting) {
    return res.status(400).json({ error: 'Admin nie je nastaveny' });
  }

  if (!verifyAdminPassword(currentPassword, setting.value)) {
    return res.status(401).json({ error: 'Nespravne aktualne heslo' });
  }

  const hashedNew = bcryptHash(newPassword);
  db.prepare("UPDATE settings SET value = ? WHERE key = 'admin_password'").run(hashedNew);

  // A new password ends EVERY device's session, this one's too (the client logs in
  // again) — the point of changing a password that may have leaked.
  endAllAdminSessions();

  res.json({ success: true, message: 'Heslo bolo zmenene' });
});

export default router;
