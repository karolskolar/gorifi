import db, { hashLoginToken } from '../db/schema.js';

// Validate an admin session token. Tokens are issued by `routes/admin.js`
// `mintAdminToken()` (password AND Google login) and live in `admin_sessions`, ONE
// ROW PER DEVICE, stored as the SHA-256 of the token (PO 2026-11-12 — before, one
// `settings('admin_token')` row meant every login logged every other device out).
// `POST /api/admin/verify` and the public logout read through this same function, so
// the three cannot drift.
function isValidAdminToken(token) {
  // A header is a string or absent; anything else (an array from a repeated header)
  // opens nothing — and never reaches `createHash`, which would throw.
  if (typeof token !== 'string' || !token) return false;

  const row = db.prepare('SELECT expires_at FROM admin_sessions WHERE token_hash = ?')
    .get(hashLoginToken(token));
  return !!row && Date.now() < row.expires_at;
}

// Express middleware: reject any request that does not carry a valid admin
// token in the X-Admin-Token header. Apply to every privileged route.
export function requireAdmin(req, res, next) {
  const token = req.headers['x-admin-token'];
  if (!isValidAdminToken(token)) {
    return res.status(401).json({ error: 'Neautorizovaný prístup' });
  }
  next();
}

export { isValidAdminToken };
