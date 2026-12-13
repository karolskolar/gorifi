import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import crypto from 'crypto';
// WA-T1: the one-time `phone_e164` back-fill below normalises with THE one normaliser
// (21 §UC-WA-002 — no second E.164 computation anywhere in backend/src).
import { toE164 } from '../helpers/phone.js';
import { TEMPLATE_KEYS, seedSettingValue, templateSettingKey } from '../helpers/template-render.js';
import { isLegacyHandOverKey, legacyHandOverSegmentKey } from '../helpers/segment-keys.js';
import { scanPlaceholders, unresolvedColumn } from '../helpers/outbox-scan.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const dbPath = process.env.DB_PATH || join(__dirname, 'database.sqlite');

// Unambiguous alphabet (no 0/O/I/1). Codes are generated with a CSPRNG
// (crypto.randomInt) rather than Math.random so UIDs and invite codes are not
// predictable (SEC-S2).
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCode(length) {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return out;
}

// Generate a unique 8-character alphanumeric ID
function generateUid() {
  return randomCode(8);
}

// Generate an invite code. Lengthened from 5 to 8 chars (SEC-S2) — ~40 bits of
// entropy, no longer brute-forceable. Existing 5-char codes stay valid (lookup
// is an exact match, length-agnostic).
function generateInviteCode() {
  return randomCode(8);
}

// Generate a guest share-link token. 14 chars over the same CSPRNG alphabet
// (~70 bits) — comfortably above the 12-char floor the guest-orders design
// sets, because the token is the only thing protecting the link (SEC-S2).
// ⚠ A LINK token (per-cycle `guest_order_links.token` or a host's standing
// `friends.guest_link_token`) is minted through `helpers/standing-link.js
// uniqueGuestToken()`, which checks BOTH spaces (19 §UC-GL-001) — never by calling
// this with a one-table retry. `routes/guest.js`'s `uniqueOrderToken()` is the other
// caller, for `guest_orders.order_token`, a different space.
function generateGuestToken() {
  return randomCode(14);
}

// Generate a temporary password for a friend created by an admin approval
// (IA-T1, 07 §UC-IA-001). 12 chars over the same unambiguous alphabet (~60
// bits), which clears the ≥8-char password policy. SEC-S2: it delegates to the
// module-private `randomCode` — never a second RNG, and deliberately NOT a
// re-export of `generateGuestToken()`, which is a guest-token concept.
function generateTempPassword() {
  return randomCode(12);
}

// ── Magic-link login tokens (09 §UC-ML-001, ML-T1) ───────────────────────────
// The raw token is 256 bits of CSPRNG entropy rendered as 64 lowercase hex
// chars. It exists in exactly two places, ever: the URL inside the outbound
// e-mail and, transiently, the redeeming request body — never persisted raw,
// never logged, never in any API response (the temp-password discipline,
// 07 §UC-IA-005).
//
// SEC-S2: this is the same `crypto.randomBytes` call `friend-auth.js` already
// uses for session tokens, deliberately NOT `randomCode()` — the unambiguous
// alphabet above exists so a human can retype a code, and nobody retypes a
// login link. It is not a second RNG concept either way.
function generateLoginToken() {
  return crypto.randomBytes(32).toString('hex');
}

// At rest we store SHA-256 of the raw token, hex. ⚠ SHA-256, NOT bcrypt: the
// input is already 256-bit random, so a slow hash buys nothing against a
// search space no attacker can enumerate (01-architecture, verbatim). It also
// has to stay deterministic — redemption looks the row up by
// `WHERE token_hash = ?`, which a salted hash makes impossible.
function hashLoginToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

// 15 minutes. ⚠ A fixed constant on purpose — NOT env-tunable. Nothing in the
// sources asks for tunability, and the e2e manufactures an expired token by
// writing `login_tokens.expires_at` directly rather than by shrinking a knob
// (09 §UC-ML-001 / §UC-ML-010 item 2), so a knob would exist only as a way to
// weaken the TTL in production by accident.
const LOGIN_TOKEN_TTL_MS = 15 * 60 * 1000;

// `bdb` is the real better-sqlite3 (file-backed, WAL) connection used by the
// query helpers. `db` is a thin shim exposing the sql.js-style methods the
// migration code in initDb was written against, so that migration logic stays
// unchanged — it still runs verbatim on the existing SQLite file.
let bdb = null;
let db = null;

function initDb() {
  bdb = new Database(dbPath);
  bdb.pragma('journal_mode = WAL');   // durable incremental writes; no whole-file rewrite
  bdb.pragma('foreign_keys = ON');

  db = {
    // no params  → DDL / PRAGMA via exec; with params → prepared statement
    run(sql, params) {
      if (params && params.length) bdb.prepare(sql).run(...params);
      else bdb.exec(sql);
    },
    // Emulates sql.js's exec: SELECTs return [{ columns, values }] (or [] if empty).
    exec(sql) {
      const stmt = bdb.prepare(sql);
      if (stmt.reader) {
        const rows = stmt.all();
        if (rows.length === 0) return [];
        const columns = Object.keys(rows[0]);
        return [{ columns, values: rows.map((r) => columns.map((c) => r[c])) }];
      }
      bdb.exec(sql);
      return [];
    },
    prepare(sql) {
      const stmt = bdb.prepare(sql);
      return {
        get: (...p) => stmt.get(...p),
        run: (...p) => stmt.run(...p),
        all: (...p) => stmt.all(...p),
      };
    },
  };

  // Create tables
  db.run(`
    CREATE TABLE IF NOT EXISTS order_cycles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      status TEXT DEFAULT 'open' CHECK (status IN ('planned', 'open', 'locked', 'completed')),
      shared_password TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      opens_at TEXT,
      closes_at TEXT,
      stage TEXT CHECK (stage IN ('ordered', 'arrived', 'ready'))
    )
  `);

  // Migration: Add shared_password column if it doesn't exist (for existing databases)
  try {
    db.run('ALTER TABLE order_cycles ADD COLUMN shared_password TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add total_friends column to store friend count at cycle creation time
  try {
    db.run('ALTER TABLE order_cycles ADD COLUMN total_friends INTEGER DEFAULT 0');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add markup_ratio column for per-cycle price markup (e.g., 1.19 = 19% markup)
  try {
    db.run('ALTER TABLE order_cycles ADD COLUMN markup_ratio REAL DEFAULT 1.0');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add expected_date column for expected order date/time
  try {
    db.run('ALTER TABLE order_cycles ADD COLUMN expected_date TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add plan_note column for preliminary cycle schedule text
  try {
    db.run('ALTER TABLE order_cycles ADD COLUMN plan_note TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add parcel delivery columns to order_cycles
  try {
    db.run('ALTER TABLE order_cycles ADD COLUMN parcel_enabled INTEGER DEFAULT 0');
  } catch (e) {}
  try {
    db.run('ALTER TABLE order_cycles ADD COLUMN parcel_fee REAL DEFAULT 0');
  } catch (e) {}

  // Migration: Update CHECK constraint to allow 'planned' status
  // SQLite can't ALTER CHECK constraints, so recreate table if needed
  try {
    db.run("INSERT INTO order_cycles (name, status) VALUES ('_check_test', 'planned')");
    db.run("DELETE FROM order_cycles WHERE name = '_check_test'");
  } catch (e) {
    // CHECK constraint rejects 'planned', recreate table
    db.run('PRAGMA foreign_keys = OFF');
    db.run(`CREATE TABLE order_cycles_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      status TEXT DEFAULT 'open' CHECK (status IN ('planned', 'open', 'locked', 'completed')),
      shared_password TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      total_friends INTEGER DEFAULT 0,
      markup_ratio REAL DEFAULT 1.0,
      expected_date TEXT,
      plan_note TEXT,
      type TEXT DEFAULT 'coffee'
    )`);
    db.run('INSERT INTO order_cycles_new SELECT id, name, status, shared_password, created_at, total_friends, markup_ratio, expected_date, plan_note, type FROM order_cycles');
    db.run('DROP TABLE order_cycles');
    db.run('ALTER TABLE order_cycles_new RENAME TO order_cycles');
    db.run('PRAGMA foreign_keys = ON');
  }

  // Migration (CS-T1, 17 §UC-CS-001): the cycle STAGE model — the two planning
  // dates (`opens_at` / `closes_at`, ISO `YYYY-MM-DD`, informational, never a
  // scheduler) and `stage`, where a LOCKED cycle's coffee is.
  //
  // ⚠⚠ THESE THREE ALTERS MUST STAY **AFTER** THE `_check_test` RECREATE BLOCK
  // ABOVE. That block rebuilds `order_cycles` from a HARD-CODED column list and an
  // `INSERT ... SELECT` naming those same columns, so ANY column added before it is
  // silently DROPPED on every database where it fires (an old one whose CHECK
  // constraint still rejects 'planned'). The `CREATE TABLE IF NOT EXISTS` above
  // carries them too — CLAUDE.md: a column on a table already in prod needs CREATE
  // **and** ALTER — and on a fresh database the recreate never fires, so the pair is
  // consistent in both directions.
  //
  // ⚠ RECORDED, NOT FIXED HERE: that recreate block also omits `parcel_enabled` /
  // `parcel_fee`, a pre-existing latent defect on very old databases. It is
  // explicitly out of this module's scope (17 §UC-CS-001) — do not "fix" it in
  // passing.
  //
  // SQLite accepts a CHECK constraint in ADD COLUMN, so the enum is enforced at the
  // storage layer too. The route still validates FIRST: a `SQLITE_CONSTRAINT_CHECK`
  // throw is a 500, never an acceptable answer to a malformed body (§UC-CS-002).
  // `helpers/cycle-stage.js CYCLE_STAGES` is the one home for the same three values.
  //
  // NO BACKFILL: existing locked cycles keep `stage = NULL`, and every reader treats
  // NULL under `locked` as `ordered`.
  try {
    db.run('ALTER TABLE order_cycles ADD COLUMN opens_at TEXT');
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    db.run('ALTER TABLE order_cycles ADD COLUMN closes_at TEXT');
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    db.run("ALTER TABLE order_cycles ADD COLUMN stage TEXT CHECK (stage IN ('ordered', 'arrived', 'ready'))");
  } catch (e) {
    // Column already exists, ignore
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      description1 TEXT,
      description2 TEXT,
      roast_type TEXT,
      purpose TEXT,
      price_250g REAL,
      price_1kg REAL,
      image TEXT,
      active INTEGER DEFAULT 1,
      FOREIGN KEY (cycle_id) REFERENCES order_cycles(id) ON DELETE CASCADE
    )
  `);

  // Migration: Add image column if it doesn't exist (for existing databases)
  try {
    db.run('ALTER TABLE products ADD COLUMN image TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add price_20pc5g column for capsule products
  try {
    db.run('ALTER TABLE products ADD COLUMN price_20pc5g REAL');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration (PC-T12): Add price_8pc12g column for brew-bag products (8 × 12 g)
  try {
    db.run('ALTER TABLE products ADD COLUMN price_8pc12g REAL');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add price_150g and price_200g columns for new variants
  try {
    db.run('ALTER TABLE products ADD COLUMN price_150g REAL');
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    db.run('ALTER TABLE products ADD COLUMN price_200g REAL');
  } catch (e) {
    // Column already exists, ignore
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS friends (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      access_token TEXT UNIQUE NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (cycle_id) REFERENCES order_cycles(id) ON DELETE CASCADE
    )
  `);

  // Migration: Add active column for global friends management
  // (cycle_id becomes unused but SQLite doesn't support DROP COLUMN)
  try {
    db.run('ALTER TABLE friends ADD COLUMN active INTEGER DEFAULT 1');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add display_name column (optional, for full name like "Ivet a Peto")
  try {
    db.run('ALTER TABLE friends ADD COLUMN display_name TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add uid column (unique identifier, system-generated, immutable)
  try {
    db.run('ALTER TABLE friends ADD COLUMN uid TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Generate UIDs for existing friends that don't have one
  try {
    const friendsWithoutUid = db.exec("SELECT id FROM friends WHERE uid IS NULL");
    if (friendsWithoutUid.length > 0 && friendsWithoutUid[0].values.length > 0) {
      for (const row of friendsWithoutUid[0].values) {
        const friendId = row[0];
        let uid = generateUid();
        // Ensure uniqueness
        let existing = db.exec(`SELECT id FROM friends WHERE uid = '${uid}'`);
        while (existing.length > 0 && existing[0].values.length > 0) {
          uid = generateUid();
          existing = db.exec(`SELECT id FROM friends WHERE uid = '${uid}'`);
        }
        db.run(`UPDATE friends SET uid = '${uid}' WHERE id = ${friendId}`);
      }
    }
  } catch (e) {
    console.error('Migration error (generating UIDs):', e.message);
  }

  // Add UNIQUE index on uid if not exists (separate step to avoid issues with NULL values)
  try {
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_friends_uid ON friends(uid) WHERE uid IS NOT NULL');
  } catch (e) {
    // Index already exists or other error, ignore
  }

  // Migration: Add packeta_address for default Packeta pickup point
  try {
    db.run('ALTER TABLE friends ADD COLUMN packeta_address TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add phone column for onboarding-captured contact info
  try {
    db.run('ALTER TABLE friends ADD COLUMN phone TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add email column for onboarding-captured contact info
  try {
    db.run('ALTER TABLE friends ADD COLUMN email TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add onboarding_source column to tag friends with the onboarding link's note
  try {
    db.run('ALTER TABLE friends ADD COLUMN onboarding_source TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      friend_id INTEGER NOT NULL,
      cycle_id INTEGER NOT NULL,
      status TEXT DEFAULT 'draft' CHECK (status IN ('draft', 'submitted')),
      paid INTEGER DEFAULT 0,
      total REAL DEFAULT 0,
      submitted_at DATETIME,
      handed_over_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (friend_id) REFERENCES friends(id) ON DELETE CASCADE,
      FOREIGN KEY (cycle_id) REFERENCES order_cycles(id) ON DELETE CASCADE
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      variant TEXT NOT NULL CHECK (variant IN ('250g', '1kg')),
      quantity INTEGER NOT NULL DEFAULT 1,
      price REAL NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    )
  `);

  // Migration: Recreate order_items table to allow '20pc5g' variant
  // SQLite doesn't support ALTER TABLE to modify CHECK constraints
  try {
    // Check if migration is needed by looking for the old constraint
    const tableInfo = db.exec("SELECT sql FROM sqlite_master WHERE type='table' AND name='order_items'");
    const tableSql = tableInfo[0]?.values[0]?.[0] || '';

    if (tableSql.includes("IN ('250g', '1kg')") && !tableSql.includes("'20pc5g'")) {
      // Create new table without restrictive CHECK constraint
      db.run(`
        CREATE TABLE order_items_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          order_id INTEGER NOT NULL,
          product_id INTEGER NOT NULL,
          variant TEXT NOT NULL,
          quantity INTEGER NOT NULL DEFAULT 1,
          price REAL NOT NULL,
          FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
          FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
        )
      `);

      // Copy data from old table
      db.run(`
        INSERT INTO order_items_new (id, order_id, product_id, variant, quantity, price)
        SELECT id, order_id, product_id, variant, quantity, price FROM order_items
      `);

      // Drop old table and rename new one
      db.run('DROP TABLE order_items');
      db.run('ALTER TABLE order_items_new RENAME TO order_items');
    }
  } catch (e) {
    console.error('Migration error (order_items variant constraint):', e.message);
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  // Migration: Add packed column to orders
  try {
    db.run('ALTER TABLE orders ADD COLUMN packed INTEGER DEFAULT 0');
  } catch (e) {
    // Column already exists, ignore
  }

  try {
    db.run('ALTER TABLE orders ADD COLUMN packed_at DATETIME');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration (DP-T1, 16 §UC-DP-002): stage 3 of the distribution pipeline — the
  // moment the bag physically left the admin's hands. `packed_at` (above) is the
  // ledger moment; this one is ledger-NEUTRAL by design and writes no
  // `transactions` row, ever (the hand-over routes are DP-T3/DP-T4's).
  //
  // ⚠ CREATE *and* ALTER, the house rule for a column on a table that already
  // exists in prod/staging, where `CREATE TABLE IF NOT EXISTS orders` is a no-op.
  // There is deliberately NO `orders.stage` column beside it: the stage is DERIVED
  // from `packed` + `handed_over_at` (§UC-DP-003), never stored twice.
  try {
    db.run('ALTER TABLE orders ADD COLUMN handed_over_at DATETIME');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Persist per-item Distribution packing checkboxes (GSO-T1).
  // Previously the checkbox state lived only in Distribution.vue and evaporated
  // on refresh; this column makes partial-delivery state durable.
  try {
    db.run('ALTER TABLE order_items ADD COLUMN packed INTEGER DEFAULT 0');
  } catch (e) {
    // Column already exists, ignore
  }

  // „Dodám neskôr" (PO 2026-12-13, learnings 18): the coffee is late, not cancelled.
  // The line STAYS in the order (and in its price) and is written `packed = 1,
  // deferred = 1` — ticked, so every packing / hand-over gate already treats the bag
  // as complete without knowing this column, and flagged, so the screens can say the
  // line is still owed. `helpers/undelivered.js` is the only writer.
  try {
    db.run('ALTER TABLE order_items ADD COLUMN deferred INTEGER DEFAULT 0');
  } catch (e) {
    // Column already exists, ignore
  }

  // Create pickup_locations table
  db.run(`
    CREATE TABLE IF NOT EXISTS pickup_locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      address TEXT,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Migration: Add for_coffee and for_bakery columns to pickup_locations
  try {
    db.run('ALTER TABLE pickup_locations ADD COLUMN for_coffee INTEGER DEFAULT 1');
  } catch (e) {}
  try {
    db.run('ALTER TABLE pickup_locations ADD COLUMN for_bakery INTEGER DEFAULT 1');
  } catch (e) {}

  // Migration (PO 2026-12-12): a pickup row is either a PLACE („Neškôlka") or a PERSON
  // who collects other friends' bags („Janči"). Until now both lived in this list
  // undistinguished. `kind` separates them; `friend_id` optionally links a person row
  // to the friend it is, so that friend's own choice of place is inherited by the
  // orders that named them (`helpers/pickup.js`, learnings 06 §collectors).
  // ⚠ Every existing row defaults to 'place' — the admin re-classifies in Settings,
  // and THAT conversion (not this migration) moves the referencing orders.
  try {
    db.run("ALTER TABLE pickup_locations ADD COLUMN kind TEXT DEFAULT 'place'");
  } catch (e) {}
  try {
    db.run('ALTER TABLE pickup_locations ADD COLUMN friend_id INTEGER');
  } catch (e) {}

  // Migration: Add pickup_location_id and pickup_location_note to orders
  try {
    db.run('ALTER TABLE orders ADD COLUMN pickup_location_id INTEGER');
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    db.run('ALTER TABLE orders ADD COLUMN pickup_location_note TEXT');
  } catch (e) {
    // Column already exists, ignore
  }
  // Migration (PO 2026-12-12): WHO takes the bag over, when it is not the friend who
  // ordered it — a `pickup_locations` row of kind 'person'. `pickup_location_id` then
  // holds the PLACE the collector's bundle goes to (inherited or admin-assigned, NULL
  // while unknown). `helpers/pickup.js` is the only writer.
  try {
    db.run('ALTER TABLE orders ADD COLUMN pickup_collector_id INTEGER');
  } catch (e) {
    // Column already exists, ignore
  }

  // The PARCEL's contact (PO 2026-12-13, learnings 01 §Packeta contact): Packeta needs
  // a phone and an e-mail on every parcel, and until now the only source was the
  // friend's PROFILE — which may hold neither. The order's Packeta submit now carries
  // them; the board and the labels read the order's first, the profile's second.
  // Not a WhatsApp recipient column: no `phone_e164` twin (that rule is for
  // `friends.phone` / the guest phones). `routes/orders.js` submit is the only writer.
  for (const column of ['packeta_phone', 'packeta_email']) {
    try {
      db.run(`ALTER TABLE orders ADD COLUMN ${column} TEXT`);
    } catch (e) {
      // Column already exists, ignore
    }
  }

  // Migration: Add parcel delivery columns to orders
  try {
    db.run('ALTER TABLE orders ADD COLUMN delivery_fee REAL DEFAULT 0');
  } catch (e) {}
  try {
    db.run('ALTER TABLE orders ADD COLUMN packeta_address TEXT');
  } catch (e) {}

  // Migration (PO 2026-10-01): the ledger amount each toggle ACTUALLY posted, so its
  // reversal negates exactly that. Since this date both legs post goods + Packeta
  // fee (`helpers/packing.js orderLedgerAmount()`), and the fee can move AFTER a leg
  // was posted (a Packeta → pickup switch zeroes it). NULL = posted before this
  // migration = `roundMoney(total)` (the old goods-only rule) — no back-fill, the
  // fallback is that rule. Written ONLY by `helpers/packing.js` and
  // `PATCH /orders/:id/paid`.
  try {
    db.run('ALTER TABLE orders ADD COLUMN packed_amount REAL');
  } catch (e) {}
  try {
    db.run('ALTER TABLE orders ADD COLUMN paid_amount REAL');
  } catch (e) {}

  // „Som na suchu!" (PO 2026-10-09): the friend asks for this order to be delivered
  // first because they are running out of coffee. NULL = not asked; a timestamp = when
  // they flagged it. A WISH, never a promise and never money: no ledger row, no status,
  // no stage. Written ONLY by `PATCH /orders/cycle/:cycleId/friend/:friendId/urgent`
  // (the friend themself); the admin only READS it (orders tab + /distribution).
  try {
    db.run('ALTER TABLE orders ADD COLUMN urgent_at DATETIME');
  } catch (e) {}

  // Create transactions table for balance tracking
  db.run(`
    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      friend_id INTEGER NOT NULL,
      order_id INTEGER,
      type TEXT NOT NULL CHECK (type IN ('payment', 'charge', 'adjustment')),
      amount REAL NOT NULL,
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (friend_id) REFERENCES friends(id) ON DELETE CASCADE,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL
    )
  `);

  // Create bakery_products table (persistent catalog)
  db.run(`
    CREATE TABLE IF NOT EXISTS bakery_products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT,
      weight_grams INTEGER,
      price REAL NOT NULL,
      composition TEXT,
      category TEXT NOT NULL DEFAULT 'slané',
      image TEXT,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Migration: Add subtitle column to bakery_products
  try {
    db.run('ALTER TABLE bakery_products ADD COLUMN subtitle TEXT');
  } catch (e) {}

  // Create bakery_product_variants table
  db.run(`
    CREATE TABLE IF NOT EXISTS bakery_product_variants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bakery_product_id INTEGER NOT NULL,
      label TEXT,
      weight_grams INTEGER,
      price REAL NOT NULL,
      sort_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (bakery_product_id) REFERENCES bakery_products(id) ON DELETE CASCADE
    )
  `);

  // Migration: Populate variants from existing bakery_products that have no variants yet
  try {
    const existingVariants = db.exec('SELECT COUNT(*) FROM bakery_product_variants');
    const count = existingVariants[0]?.values[0]?.[0] || 0;
    if (count === 0) {
      const productsWithPrice = db.exec('SELECT id, weight_grams, price FROM bakery_products WHERE price IS NOT NULL');
      if (productsWithPrice.length > 0 && productsWithPrice[0].values.length > 0) {
        for (const row of productsWithPrice[0].values) {
          const [id, weight_grams, price] = row;
          db.run('INSERT INTO bakery_product_variants (bakery_product_id, weight_grams, price, sort_order) VALUES (?, ?, ?, 0)',
            [id, weight_grams, price]);
        }
      }
    }
  } catch (e) {
    console.error('Migration error (bakery product variants):', e.message);
  }

  // Create cycle_bakery_products junction table
  db.run(`
    CREATE TABLE IF NOT EXISTS cycle_bakery_products (
      cycle_id INTEGER NOT NULL,
      bakery_product_id INTEGER NOT NULL,
      PRIMARY KEY (cycle_id, bakery_product_id),
      FOREIGN KEY (cycle_id) REFERENCES order_cycles(id) ON DELETE CASCADE,
      FOREIGN KEY (bakery_product_id) REFERENCES bakery_products(id)
    )
  `);

  // Create friend_subscriptions table
  db.run(`
    CREATE TABLE IF NOT EXISTS friend_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      friend_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (friend_id) REFERENCES friends(id) ON DELETE CASCADE,
      UNIQUE(friend_id, type)
    )
  `);

  // Migration: Add type column to order_cycles
  try {
    db.run("ALTER TABLE order_cycles ADD COLUMN type TEXT DEFAULT 'coffee'");
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add bakery-support columns to products
  try {
    db.run('ALTER TABLE products ADD COLUMN source_bakery_product_id INTEGER');
  } catch (e) {}
  try {
    db.run('ALTER TABLE products ADD COLUMN price_unit REAL');
  } catch (e) {}
  try {
    db.run('ALTER TABLE products ADD COLUMN weight_grams INTEGER');
  } catch (e) {}
  try {
    db.run('ALTER TABLE products ADD COLUMN composition TEXT');
  } catch (e) {}
  try {
    db.run('ALTER TABLE products ADD COLUMN variant_label TEXT');
  } catch (e) {}
  try {
    db.run('ALTER TABLE products ADD COLUMN source_variant_id INTEGER');
  } catch (e) {}

  // Migration: Add roastery column for multi-roastery support
  try {
    db.run('ALTER TABLE products ADD COLUMN roastery TEXT');
  } catch (e) {}

  // Migration: Add price_500g column for 500g variant
  try {
    db.run('ALTER TABLE products ADD COLUMN price_500g REAL');
  } catch (e) {}

  // Migration: Add stock_limit_g column for per-product stock limits (in grams)
  try {
    db.run('ALTER TABLE products ADD COLUMN stock_limit_g INTEGER');
  } catch (e) {}

  // Migration: Add username column for per-user authentication
  try {
    db.run('ALTER TABLE friends ADD COLUMN username TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add password_hash column for per-user authentication (bcrypt)
  try {
    db.run('ALTER TABLE friends ADD COLUMN password_hash TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: Add must_change_password flag. Set to 1 when an admin resets a
  // friend's password so the friend is forced to choose their own on next login.
  try {
    db.run('ALTER TABLE friends ADD COLUMN must_change_password INTEGER DEFAULT 0');
  } catch (e) {
    // Column already exists, ignore
  }

  // Add UNIQUE index on username if not exists
  try {
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_friends_username ON friends(username) WHERE username IS NOT NULL');
  } catch (e) {
    // Index already exists or other error, ignore
  }

  // Migration (GA-T1, 10 §UC-GA-001): Google sign-in identity on a friend.
  // `google_sub` is the ID token's `sub` claim — the ONLY identity key
  // (01 §Auth extensions: stable, never reassigned; NEVER the e-mail). NULL
  // means "not linked". ⚠ It must never appear in any API response (the module
  // 11 §UC-FC-005 strip rule).
  try {
    db.run('ALTER TABLE friends ADD COLUMN google_sub TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Display only — refreshed on Google login and on re-link; never used for
  // matching. NULL when the token's `email_verified` was false.
  try {
    db.run('ALTER TABLE friends ADD COLUMN google_email TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // The "už sa nepýtať" flag behind the post-login link prompt (§UC-GA-006).
  // One-way by design: the manual profile trigger is the way back, not a reset.
  try {
    db.run('ALTER TABLE friends ADD COLUMN google_prompt_dismissed INTEGER DEFAULT 0');
  } catch (e) {
    // Column already exists, ignore
  }

  // ⚠ Its OWN try/catch, deliberately NOT folded into the ALTER above: on an
  // already-migrated database the ALTER throws "duplicate column", and a shared
  // catch would swallow that and skip the CREATE INDEX entirely — leaving the
  // index on freshly created databases only. Same shape as idx_friends_username.
  // A bare ALTER TABLE cannot add UNIQUE, so the partial index is the mechanism
  // behind every "already linked" 409 in module 10.
  try {
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_friends_google_sub ON friends(google_sub) WHERE google_sub IS NOT NULL');
  } catch (e) {
    // Index already exists or other error, ignore
  }

  // Create friend_sessions table for token-based authentication
  db.run(`
    CREATE TABLE IF NOT EXISTS friend_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      friend_id INTEGER NOT NULL,
      token TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (friend_id) REFERENCES friends(id) ON DELETE CASCADE
    )
  `);

  // Migration: session provenance (09 §UC-ML-001, ML-T1).
  // NULL — the default and every pre-existing row — means "password or legacy
  // login". ML-T3 writes 'magic_link' at redemption, which is what the
  // §UC-ML-008 `currentPassword` waiver keys on.
  // ⚠ Deliberately value-agnostic: TEXT, no CHECK, no enum. Module 10 may add
  // 'google', and a constraint here would turn that into a schema migration.
  try {
    db.run('ALTER TABLE friend_sessions ADD COLUMN via TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Create login_tokens table for magic-link recovery (09 §UC-ML-001, ML-T1).
  // Only the SHA-256 of the token is stored (see hashLoginToken above), and
  // lookups are by that hash alone — hence UNIQUE.
  // ⚠ All three timestamps are ms-epoch INTEGERs, deviating from
  // friend_sessions' `created_at DATETIME DEFAULT CURRENT_TIMESTAMP` on
  // purpose: the per-friend cooldown (§UC-ML-003) compares in milliseconds, and
  // second-resolution timestamps are this repo's documented tiebreak trap
  // (CLAUDE.md, GSO-T8 — two rows written in the same second made "the newest"
  // an arbitrary pick).
  // `used_at` NULL = outstanding; setting it is the single-use mechanism.
  // The CASCADE relies on `foreign_keys = ON`, set in initDb (GSO-T9 precedent).
  db.run(`
    CREATE TABLE IF NOT EXISTS login_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      friend_id INTEGER NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (friend_id) REFERENCES friends(id) ON DELETE CASCADE
    )
  `);

  // Create vouchers table for friend discount vouchers
  db.run(`
    CREATE TABLE IF NOT EXISTS vouchers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      friend_id INTEGER NOT NULL,
      source_cycle_id INTEGER NOT NULL,
      supplier_discount REAL NOT NULL,
      applied_discount REAL NOT NULL,
      order_total REAL NOT NULL,
      retail_total REAL NOT NULL,
      voucher_amount REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined')),
      transaction_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      resolved_at DATETIME,
      FOREIGN KEY (friend_id) REFERENCES friends(id) ON DELETE CASCADE,
      FOREIGN KEY (source_cycle_id) REFERENCES order_cycles(id),
      FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE SET NULL
    )
  `);

  // Migration: Add friend grouping columns for rewards report
  try {
    db.run('ALTER TABLE friends ADD COLUMN is_root INTEGER DEFAULT 0');
  } catch (e) {}
  try {
    db.run('ALTER TABLE friends ADD COLUMN root_friend_id INTEGER');
  } catch (e) {}

  // Migration: Add invite_code column for invitation/referral system
  try {
    db.run('ALTER TABLE friends ADD COLUMN invite_code TEXT');
  } catch (e) {}

  // Generate invite codes for existing friends that don't have one
  try {
    const friendsWithoutCode = db.exec("SELECT id FROM friends WHERE invite_code IS NULL");
    if (friendsWithoutCode.length > 0 && friendsWithoutCode[0].values.length > 0) {
      for (const row of friendsWithoutCode[0].values) {
        const friendId = row[0];
        let code = generateInviteCode();
        let existing = db.exec(`SELECT id FROM friends WHERE invite_code = '${code}'`);
        while (existing.length > 0 && existing[0].values.length > 0) {
          code = generateInviteCode();
          existing = db.exec(`SELECT id FROM friends WHERE invite_code = '${code}'`);
        }
        db.run(`UPDATE friends SET invite_code = '${code}' WHERE id = ${friendId}`);
      }
    }
  } catch (e) {
    console.error('Migration error (generating invite codes):', e.message);
  }

  // Unique index on invite_code
  try {
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_friends_invite_code ON friends(invite_code) WHERE invite_code IS NOT NULL');
  } catch (e) {}

  // Migration: 18 §UC-PI-013 (PI-T9) — when this friend last acknowledged the
  // „Ako to funguje" explainer. NULL ⇒ the first login after this deploy opens it
  // once, pre-ticked.
  //
  // ⚠ NO BACK-FILL, AND THAT IS THE PRODUCT DECISION, NOT AN OVERSIGHT (§UC-PI-013's
  // `OPEN:` resolved to "no back-fill"): the explainer exists because the EXISTING
  // circle was never told how any of this works either. A
  // `UPDATE friends SET explainer_seen_at = datetime('now') WHERE explainer_seen_at
  // IS NULL` here would ship the feature to nobody who matters and look like tidying.
  //
  // ⚠ ALTER PLACEMENT — MEASURED, not inherited. CS-T1's trap is that `order_cycles`
  // is RECREATED further down this file from a hard-coded column list, so an
  // `ADD COLUMN` placed above that block is silently dropped. There is NO equivalent
  // block for `friends`: `grep -n "_new " backend/src/db/schema.js` returns EIGHT
  // lines — six that are the two recreates (`order_cycles_new` ×3 at ~188/200/202 and
  // `order_items_new` ×3 at ~424/438/444), this comment, and the unrelated `is_new`
  // COLUMN at ~1136 — and neither recreate touches this table. Counted, because
  // „there is no such block" is exactly the kind of claim CS-T1 was bitten by
  // assuming. So this ALTER is safe anywhere after the CREATE, and it
  // sits at the END of the friends migrations, in chronological order with the other
  // fifteen. ⚠ The column is deliberately NOT added to the `CREATE TABLE IF NOT
  // EXISTS friends` above — that statement is the ORIGINAL 2024 shape and every
  // column since `active` arrives by ALTER; a fresh database runs both and ends up
  // identical either way, and splitting the convention per column is how the two
  // paths start to disagree.
  try {
    db.run('ALTER TABLE friends ADD COLUMN explainer_seen_at DATETIME');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration: 19 §UC-GL-001 (GL-T1) — the host's STANDING guest link, one
  // cycle-independent `/g/:token` per host. NULL means „not minted yet": the token is
  // minted lazily by the host's first `GET /api/guest-links/standing` (D1), so there is
  // NO back-fill — a back-fill would mint a door for every friend who never shares.
  //
  // ⚠ ONE HOME for every write: `helpers/standing-link.js` (ensure + regenerate — the
  // only two writers in backend/src). It is `invite_code`'s class: a credential of the
  // public guest surface, stripped by `sanitizeFriend`, never selected by
  // `routes/guest.js`'s LINK_SELECT.
  //
  // ⚠ ALTER ONLY, NOT ALSO IN THE `CREATE TABLE IF NOT EXISTS friends` ABOVE — the
  // PI-T9 convention stated at `explainer_seen_at` just above (that CREATE is the
  // original 2024 shape and every later column arrives by ALTER; a fresh database runs
  // this ALTER too). 19 §UC-GL-001 says the same: „`friends` has no fresh CREATE path
  // for it". `guest-standing-link.spec.js` §1 proves both the fresh and the
  // pre-existing-database path.
  try {
    db.run('ALTER TABLE friends ADD COLUMN guest_link_token TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // ⚠ Its OWN try/catch, deliberately NOT folded into the ALTER above (the GA-T1
  // lesson at idx_friends_google_sub): on an already-migrated database the ALTER throws
  // „duplicate column", and a shared catch would skip this CREATE INDEX — leaving the
  // index on freshly created databases only. A bare ALTER cannot carry UNIQUE (19
  // resolved conflict 4), so this index IS the storage-layer half of the uniqueness.
  // SQLite unique indexes ignore NULLs, so unminted friends never collide. ⚠ The
  // failure is LOGGED, not swallowed silently: a skipped unique index leaves the app's
  // check as the only defence (the GA-T5 lesson), and that must be visible.
  try {
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_friends_guest_link_token ON friends(guest_link_token)');
  } catch (e) {
    console.error('Migration error (idx_friends_guest_link_token):', e.message);
  }

  // Migration: 21 §UC-WA-001 / §UC-WA-003 (WA-T1) — the two module-21 columns on
  // `friends`.
  //
  // - `phone_e164`      DERIVED from `phone` by `helpers/phone.js toE164()` at EVERY
  //                     phone writer (21 §UC-WA-002's table: admin `POST /` + `PATCH /:id`,
  //                     friend `PATCH /:id/profile`, invitations approve, onboarding) and
  //                     by the one-time back-fill below the guest_orders ALTERs. NULL when
  //                     the phone does not normalise — normalisation NEVER refuses a write.
  //                     `phone` itself stays exactly as entered.
  // - `whatsapp_opt_in` the WhatsApp consent. ⚠ The DEFAULT 1 is the MIGRATION's tool:
  //                     it gives every EXISTING friend 1 (R5.5 — they already receive the
  //                     PO's WhatsApp messages). The creation paths write it EXPLICITLY:
  //                     approve + onboarding ⇒ 0 (new people are off until they tick it),
  //                     admin `POST /api/friends` ⇒ 1 (PO 2026-09-19 — the PO creates
  //                     friends he already messages). A new INSERT INTO friends that omits
  //                     it silently opts its person IN; name it.
  //
  // ⚠ ALTER ONLY, NOT ALSO IN THE `CREATE TABLE IF NOT EXISTS friends` ABOVE — the
  // PI-T9 convention stated at `explainer_seen_at` (that CREATE is the original 2024
  // shape; every later column arrives by ALTER and a fresh database runs the ALTER too).
  // Two separate try/catches so an already-present first column cannot skip the second.
  try {
    db.run('ALTER TABLE friends ADD COLUMN phone_e164 TEXT');
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    db.run('ALTER TABLE friends ADD COLUMN whatsapp_opt_in INTEGER DEFAULT 1');
  } catch (e) {
    // Column already exists, ignore
  }

  // 23 §UC-MS-006 (PO 2026-11-14) — `friends.cup_grams`: how many grams of coffee the
  // friend puts into ONE cup, the divisor of the „Odhad šálok" card in „Moje
  // objednávky". NULLABLE, NO DEFAULT and NO back-fill on purpose: NULL means „the
  // default dose" and the default lives on the screen (`frontend/src/lib/my-stats.js
  // DEFAULT_CUP_GRAMS`), so it can change without touching a row. ONE writer — the
  // friend's own `PATCH /friends/:id/profile` (`helpers/my-stats.js parseCupGrams()`);
  // no admin route and neither `INSERT INTO friends` names the column.
  // ALTER only, like every `friends` column since `active` (the PI-T9 convention above).
  try {
    db.run('ALTER TABLE friends ADD COLUMN cup_grams INTEGER');
  } catch (e) {
    // Column already exists, ignore
  }

  // Create invitations table
  db.run(`
    CREATE TABLE IF NOT EXISTS invitations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invite_code TEXT NOT NULL,
      invited_by_friend_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT,
      status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'processed', 'rejected')),
      admin_note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      processed_at DATETIME,
      FOREIGN KEY (invited_by_friend_id) REFERENCES friends(id)
    )
  `);

  // Partial unique index: prevent duplicate pending registrations for same phone
  try {
    db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_invitations_phone_pending ON invitations(phone) WHERE status = 'pending'");
  } catch (e) {}

  // Migration (GSO-T10, §Lead Capture): tag WHERE a lead came from. Same plain-TEXT,
  // set-once-by-the-creating-route pattern as friends.onboarding_source; NULL means
  // the legacy referral flow (POST /invitations/register with an invite code), and
  // 'guest_order' means the CTA on a guest sub-order's confirmation/status screen.
  // Never written from a request body — see routes/guest.js.
  try {
    db.run('ALTER TABLE invitations ADD COLUMN source TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration (IA-T1, 07 §UC-IA-001): the login name the applicant requested on
  // the public registration form. NULL when none was requested. Written by
  // POST /invitations/register; approval never rewrites it — the invitation row
  // keeps the applicant's request as the historical record.
  try {
    db.run('ALTER TABLE invitations ADD COLUMN username TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration (IA-T1, 07 §UC-IA-001): back-link to the friend row an approval
  // created; NULL until approved. Deliberately NO foreign key — the bare
  // ALTER TABLE pattern cannot add one — so it is informational only: a hard
  // friend delete leaves it dangling and consumers must tolerate an
  // unresolvable pointer (the GSO-T9 tolerance precedent). Nothing may gate
  // behaviour on it resolving.
  try {
    db.run('ALTER TABLE invitations ADD COLUMN created_friend_id INTEGER');
  } catch (e) {
    // Column already exists, ignore
  }

  // Migration (GA-T1, 10 §UC-GA-001): the Google identity an applicant attached
  // while registering on /invite/:code. Verified once at registration time and
  // frozen thereafter — approval copies these onto the friend row (UNLESS the
  // admin re-submits with `drop_google_link: true` after an interim-collision
  // 409, in which case the friend is created with no Google link at all, and on
  // the 409 itself no friend row is written — §UC-GA-009) and NEVER rewrites
  // them back here (the 07 resolved-conflict-#4 convention: the invitation row
  // stays the historical record of what the applicant attached).
  // ⚠ NO unique index here, by design: the authoritative uniqueness check is
  // idx_friends_google_sub at approval (§UC-GA-009); the registration-time
  // checks are courtesy only (§UC-GA-008).
  try {
    db.run('ALTER TABLE invitations ADD COLUMN google_sub TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  try {
    db.run('ALTER TABLE invitations ADD COLUMN google_email TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // Initialize rewards_threshold_kg setting if not exists
  const rewardsThreshold = db.exec("SELECT * FROM settings WHERE key = 'rewards_threshold_kg'");
  if (!rewardsThreshold.length || !rewardsThreshold[0].values.length) {
    db.run("INSERT INTO settings (key, value) VALUES ('rewards_threshold_kg', '10')");
  }

  // 21 §UC-WA-001 (WA-T1) — the two module-21 operational settings, seeded at boot
  // ONLY when missing (the `rewards_threshold_kg` idiom above): the admin's value
  // survives every restart. `whatsapp_test_phone` = where the settings page's test
  // message goes ('' = none set); `whatsapp_paused` = '0' | '1', re-read by the
  // `gorifi-wa` process before each send.
  // 21 §UC-WA-001/004 (WA-T2) — the six template rows join the same loop, same rule: a
  // MISSING row is seeded, an existing one is NEVER touched (not even an invalid one —
  // `helpers/templates.js` reads that as the seed default without rewriting it). The
  // seed table and the setting-key spelling have ONE home, `helpers/template-render.js`.
  const waSettingSeeds = [
    ['whatsapp_test_phone', ''],
    ['whatsapp_paused', '0'],
    ...TEMPLATE_KEYS.map((key) => [templateSettingKey(key), seedSettingValue(key)]),
  ];
  for (const [key, value] of waSettingSeeds) {
    if (!db.prepare('SELECT 1 FROM settings WHERE key = ?').get(key)) {
      db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value);
    }
  }

  // Initialize friends_password if not exists (empty string means not set)
  const friendsPassword = db.prepare("SELECT * FROM settings WHERE key = 'friends_password'").get();
  if (!friendsPassword) {
    db.run("INSERT INTO settings (key, value) VALUES ('friends_password', '')");
  }

  // Initialize auth_mode if not exists (default: legacy)
  const authModeCheck = db.exec("SELECT * FROM settings WHERE key = 'auth_mode'");
  if (!authModeCheck.length || !authModeCheck[0].values.length) {
    db.run("INSERT INTO settings (key, value) VALUES ('auth_mode', 'legacy')");
  }

  // Onboarding links table — shareable, campaign-tagged URLs that let new
  // bakery customers self-register. Each successful submit creates a friend
  // with onboarding_source = link.note.
  db.run(`
    CREATE TABLE IF NOT EXISTS onboarding_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT UNIQUE NOT NULL,
      note TEXT NOT NULL,
      active INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Roasteries table for multi-roastery support
  db.run(`
    CREATE TABLE IF NOT EXISTS roasteries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      is_default INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Seed default roastery if table is empty
  const roasteryCount = db.exec("SELECT COUNT(*) FROM roasteries");
  if (!roasteryCount.length || !roasteryCount[0].values.length || roasteryCount[0].values[0][0] === 0) {
    db.run("INSERT INTO roasteries (name, is_default) VALUES ('Goriffee', 1)");
  }

  // ===================================================================
  // Guest shared orders — a host friend shares ONE link per cycle
  // (`/g/:token`) and their colleagues submit their own sub-orders through
  // it, without an account. All three tables are created together so the
  // guest features that build on them never have to touch migrations.
  // ===================================================================

  // One live share link per (host, cycle). Regeneration UPDATEs the token on
  // this row rather than replacing it, so the sub-orders below survive.
  //
  // ⚠ `pickup_location_id` / `pickup_location_note` are the PICKUP FALLBACK for a
  // host who has NO `orders` row of their own (PO decision, 2026-09-03 — the
  // reported case: "ak priateľ neobjedná kávu a iba jeho neregistrovaný kolega si
  // objedná, nie je … zobrazenie pick up pointu"). Such a host is still the pickup
  // party — they collect their colleagues' bags — but there was nowhere to record
  // where. This row is the only per-(host, cycle) row that always exists in that
  // state. `helpers/pickup.js` is the ONE home for choosing between the two stores;
  // never read or write these columns anywhere else.
  db.run(`
    CREATE TABLE IF NOT EXISTS guest_order_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT UNIQUE NOT NULL,
      host_friend_id INTEGER NOT NULL,
      cycle_id INTEGER NOT NULL,
      active INTEGER DEFAULT 1,
      pickup_location_id INTEGER,
      pickup_location_note TEXT,
      pickup_collector_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(host_friend_id, cycle_id),
      FOREIGN KEY (host_friend_id) REFERENCES friends(id) ON DELETE CASCADE,
      FOREIGN KEY (cycle_id) REFERENCES order_cycles(id) ON DELETE CASCADE
    )
  `);

  // ⚠ AND THE SAME TWO COLUMNS AS A MIGRATION, which is a DELIBERATE exception to
  // the GSO-T2 rule above ("all three tables are created together so the guest
  // features that build on them never have to touch migrations"). That rule stops a
  // later task re-declaring a table or a column the CREATE already has. These two
  // are genuinely NEW columns on a table that already exists in production and
  // staging, where `CREATE TABLE IF NOT EXISTS` is a no-op — so without these
  // blocks the feature would work only on a database created from scratch.
  try {
    db.run('ALTER TABLE guest_order_links ADD COLUMN pickup_location_id INTEGER');
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    db.run('ALTER TABLE guest_order_links ADD COLUMN pickup_location_note TEXT');
  } catch (e) {
    // Column already exists, ignore
  }
  // The collector column, same store rule as the two above (PO 2026-12-12) — CREATE
  // and ALTER both, because the table already exists in production.
  try {
    db.run('ALTER TABLE guest_order_links ADD COLUMN pickup_collector_id INTEGER');
  } catch (e) {
    // Column already exists, ignore
  }

  // A colleague's sub-order. `link_id` carries both host and cycle.
  // `paid` is admin-only (host sees it read-only); `delivered` is host-only
  // (admin sees it read-only). `order_token` is the guest's personal
  // status/edit URL — no account, no password.
  db.run(`
    CREATE TABLE IF NOT EXISTS guest_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      link_id INTEGER NOT NULL,
      order_token TEXT UNIQUE NOT NULL,
      guest_name TEXT NOT NULL,
      guest_phone TEXT NOT NULL,
      guest_email TEXT,
      status TEXT DEFAULT 'submitted' CHECK (status IN ('submitted', 'cancelled')),
      total REAL DEFAULT 0,
      paid INTEGER DEFAULT 0,
      paid_at DATETIME,
      delivered INTEGER DEFAULT 0,
      delivered_at DATETIME,
      handed_over_at DATETIME,
      delivery_fee REAL DEFAULT 0,
      packeta_address TEXT,
      delivery_fee_paid REAL,
      phone_e164 TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (link_id) REFERENCES guest_order_links(id) ON DELETE CASCADE
    )
  `);

  // ⚠ AND THE SAME COLUMN AS A MIGRATION — the same deliberate exception to the
  // GSO-T2 "guest tables never touch migrations" rule that the two
  // `guest_order_links` pickup columns above are, and for the same reason: this
  // table already exists in prod and staging, where the CREATE is a no-op
  // (DP-T1, 16 §UC-DP-002).
  //
  // ⚠ `handed_over_at` is NOT `delivered_at`. `delivered` / `delivered_at` stay
  // HOST-owned and unchanged in meaning (`PATCH /guest-orders/:id/delivered`): a
  // host may tick "delivered" before the admin records the hand-over. The
  // hand-over stamp is ADMIN-owned and is the distribution pipeline's stage 3.
  try {
    db.run('ALTER TABLE guest_orders ADD COLUMN handed_over_at DATETIME');
  } catch (e) {
    // Column already exists, ignore
  }

  // Module 20 (GP-T1, 20 §UC-GP-001) — guest Packeta. CREATE above AND these ALTERs:
  // `guest_orders` is in prod, where the CREATE is a no-op (the `handed_over_at` rule).
  //
  // - `delivery_fee`    the parcel fee charged for THIS sub-order, copied from
  //                     `order_cycles.parcel_fee` through `roundMoney()` at write time;
  //                     0 when not Packeta; NEVER part of `total` (product-only).
  // - `packeta_address` the free-text point (≤ 160, trimmed); NULL when not Packeta.
  //                     ⚠ THE Packeta marker: `packeta_address IS NOT NULL` ⇔ a Packeta
  //                     bag. `delivery_fee > 0` is NOT (a fee of 0 is legal, and cancel
  //                     zeroes the fee while KEEPING the address — UC-GP-006).
  // - `delivery_fee_paid` the paid SNAPSHOT (orchestrator clarification of the PO
  //                     decision 2026-09-19): ~~written ONLY by the admin paid toggle~~
  //                     → SUPERSEDED (orchestrator 2026-09-23, pending PO; learnings 12
  //                     §6): the fee part of what the guest was asked to pay, frozen at
  //                     the FIRST of {paid, cancel} — TWO writers, `softCancelGuestOrder`
  //                     and the admin paid toggle. Cancel zeroes the live fee, so the
  //                     refund („items + fee") reads this column instead.
  //                     No back-fill: NULL on every existing row (all of them via_host).
  try {
    db.run('ALTER TABLE guest_orders ADD COLUMN delivery_fee REAL DEFAULT 0');
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    db.run('ALTER TABLE guest_orders ADD COLUMN packeta_address TEXT');
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    db.run('ALTER TABLE guest_orders ADD COLUMN delivery_fee_paid REAL');
  } catch (e) {
    // Column already exists, ignore
  }

  // Module 21 (WA-T1, 21 §UC-WA-001/002) — `guest_orders.phone_e164`, derived from
  // `guest_phone` by `helpers/phone.js toE164()` at the ONE writer of `guest_phone`
  // (`routes/guest.js` checkout INSERT — identity is frozen at submit, no PUT writes
  // it). CREATE above AND this ALTER (the `handed_over_at` rule: the table is in prod).
  // NULL when the phone does not normalise; the checkout never refuses on it.
  try {
    db.run('ALTER TABLE guest_orders ADD COLUMN phone_e164 TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // The ONE-TIME back-fill of both `phone_e164` columns (21 §UC-WA-001 business rule
  // 3), AFTER both tables' ALTERs. In JS because the normaliser is JS. Idempotent by
  // construction: it only reads rows whose `phone_e164 IS NULL`, so a row that
  // normalised is never touched again, and a row that does NOT normalise stays NULL
  // and is merely re-tried on the next boot (a few dozen rows — negligible). It never
  // writes `phone` / `guest_phone`. Not exported: the e2e proves it through a
  // real boot (`whatsapp-schema.spec.js`).
  backfillPhoneE164();

  // Guest line items. `packed` mirrors order_items.packed — the persisted
  // per-item distribution checkbox.
  db.run(`
    CREATE TABLE IF NOT EXISTS guest_order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guest_order_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      variant TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      price REAL NOT NULL,
      packed INTEGER DEFAULT 0,
      deferred INTEGER DEFAULT 0,
      FOREIGN KEY (guest_order_id) REFERENCES guest_orders(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    )
  `);

  // The guest WAITLIST (19 §UC-GL-004) — „Dajte mi vedieť" contacts left on the
  // pre-open page, one row per (host, phone). A NEW table, so CREATE only (the GSO-T2
  // guest-tables rule); a later task adds a migration for it only for a column that is
  // genuinely new once this table is in prod.
  //
  // Created by GL-T1 (inert then, so `waiting_count` counted the real table from day
  // one); ~~no writer exists yet~~ — GL-T3 shipped them. Every statement that writes
  // it lives in `helpers/guest-waitlist.js`: the public `POST /api/guest/:token/waitlist`
  // (INSERT / re-arm UPDATE), the two purges (UC-GL-005: on order, after two
  // completions), the admin DELETE (UC-GL-009). Module 21 is the ONLY writer of a
  // `notified_at` timestamp (GL-T3 only resets it to NULL on re-signup).
  //
  // `cycle_id` = the LAST closed round at signup, the anchor of the two-round purge
  // (PO 2026-09-19: as specified); NULL when no round existed yet. `phone` is as
  // entered, `phone_e164` derived by `helpers/phone.js toE164()` (GL-T3) and NULL when
  // it does not normalise. `whatsapp_opt_in` DEFAULTs to 1 at the storage layer, but
  // the route writes it explicitly — an unticked consent is stored 0 (PO).
  db.run(`
    CREATE TABLE IF NOT EXISTS guest_waitlist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host_friend_id INTEGER NOT NULL,
      cycle_id INTEGER,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      phone_e164 TEXT,
      whatsapp_opt_in INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      notified_at DATETIME,
      FOREIGN KEY (host_friend_id) REFERENCES friends(id) ON DELETE CASCADE,
      FOREIGN KEY (cycle_id) REFERENCES order_cycles(id) ON DELETE SET NULL
    )
  `);

  // Undelivered order lines (PO 2026-12-13, learnings 18). The roastery did not send
  // a coffee, so the admin takes the line (or part of its quantity) OUT of the order:
  // `order_items` / `guest_order_items` are REDUCED (or the row deleted) and the taken
  // quantity is recorded here — so every existing reader of the item tables (totals,
  // kilos, stats, labels, the packing gate) sees the order as it will really be
  // delivered, and only the new surfaces read this table. Exactly one of `order_id` /
  // `guest_order_id` is set. `price` is the line's UNIT snapshot, `amount` = price ×
  // quantity. `refund_due` = the party had already PAID when the line was taken;
  // `refunded_at` = the admin sent the money back. `helpers/undelivered.js` is the
  // ONLY writer. No FKs on purpose: the record must survive a re-imported product.
  db.run(`
    CREATE TABLE IF NOT EXISTS undelivered_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id INTEGER NOT NULL,
      order_id INTEGER,
      guest_order_id INTEGER,
      product_id INTEGER NOT NULL,
      variant TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      price REAL NOT NULL,
      amount REAL NOT NULL,
      note TEXT,
      item_packed INTEGER NOT NULL DEFAULT 0,
      item_deferred INTEGER NOT NULL DEFAULT 0,
      refund_due INTEGER NOT NULL DEFAULT 0,
      refunded_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_undelivered_items_cycle ON undelivered_items(cycle_id)');
  // `item_deferred`: the taken line was a „dodám neskôr" one — the undo returns it as
  // such. An ALTER too, because the table reached staging before the column did.
  try {
    db.run('ALTER TABLE undelivered_items ADD COLUMN item_deferred INTEGER NOT NULL DEFAULT 0');
  } catch (e) {
    // Column already exists, ignore
  }
  // The guest half of „dodám neskôr" (see `order_items.deferred` above). The table is
  // created further up without it, so the ALTER is what adds it everywhere.
  try {
    db.run('ALTER TABLE guest_order_items ADD COLUMN deferred INTEGER DEFAULT 0');
  } catch (e) {
    // Column already exists, ignore
  }

  // The idempotency key of the waitlist write (UC-GL-004 rule 4): one row per
  // (host, phone_e164). PARTIAL, so rows whose phone does not normalise never collide —
  // GL-T3 dedupes those on the raw string in the app. A partial index cannot live
  // inside the CREATE TABLE, hence its own statement; own try/catch, LOGGED, for the
  // same reason as idx_friends_guest_link_token above.
  try {
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_guest_waitlist_host_e164 ON guest_waitlist(host_friend_id, phone_e164) WHERE phone_e164 IS NOT NULL');
  } catch (e) {
    console.error('Migration error (idx_guest_waitlist_host_e164):', e.message);
  }

  // ===================================================================
  // Coffee product catalog (module 12, PC-T1 — 12 §UC-PC-001). One row per
  // real-world Goriffee coffee; cycle `products` rows are snapshots that link
  // back via products.source_coffee_product_id. Identity is
  // (normalized_name, roastery) — normalized by helpers/catalog.js
  // normalizeProductName, THE one home for that pipeline.
  //
  // ⚠ The UNIQUE(normalized_name, roastery) lives INSIDE the CREATE TABLE,
  // deliberately NOT as a separately-created UNIQUE index wrapped in a
  // swallowing try/catch — the GA-T5 lesson: an index whose creation can be
  // silently skipped leaves the app's dedupe check as the only defence.
  //
  // `region`/`altitude`/`farm`/`variety`/`processing` are informational
  // attributes: admin-entered once, display-only (module 13's detail modal),
  // NEVER written by the importer or the migration (brief Decision 9).
  // `is_new`/`curator_pick_note` are columns only — the feature is module 14.
  // No flavor_chips column exists (resolved decision 10).
  // ===================================================================
  db.run(`
    CREATE TABLE IF NOT EXISTS coffee_products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      roastery TEXT NOT NULL DEFAULT 'Goriffee',
      country TEXT,
      region TEXT,
      altitude TEXT,
      farm TEXT,
      variety TEXT,
      processing TEXT,
      description1 TEXT,
      description2 TEXT,
      roast_type TEXT,
      purpose TEXT,
      is_new INTEGER DEFAULT 0,
      curator_pick_note TEXT,
      image TEXT,
      status TEXT NOT NULL DEFAULT 'available'
        CHECK (status IN ('available','retired')),
      price_150g REAL, price_200g REAL, price_250g REAL,
      price_500g REAL, price_1kg REAL, price_20pc5g REAL, price_8pc12g REAL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(normalized_name, roastery)
    )
  `);

  // Migration (PC-T1): link a cycle snapshot to its catalog row. The ONLY
  // change to an existing table for module 12. Bare ALTER, no FK — the house
  // precedent (07 §UC-IA-001); safe because the merge tool (UC-PC-007) is the
  // only deleter of catalog rows and it repoints links first. Every consumer
  // must tolerate NULL (unmigrated / pre-feature rows).
  try {
    db.run('ALTER TABLE products ADD COLUMN source_coffee_product_id INTEGER');
  } catch (e) {
    // Column already exists, ignore
  }

  // Stats-join index. IF NOT EXISTS and deliberately OUTSIDE any try/catch:
  // if this ever fails it must fail LOUDLY, not be swallowed (the GA-T5
  // lesson). The UNIQUE(normalized_name, roastery) above doubles as the
  // catalog lookup index.
  db.run('CREATE INDEX IF NOT EXISTS idx_products_source_coffee ON products(source_coffee_product_id)');

  // Migration (PC-T12): coffee_products is an existing table on deployed DBs,
  // so the new brew-bag price column also needs the house try/catch ALTER
  // (the CREATE above covers fresh databases only).
  try {
    db.run('ALTER TABLE coffee_products ADD COLUMN price_8pc12g REAL');
  } catch (e) {
    // Column already exists, ignore
  }

  // Split rules (PC-T13, PM option B): one sheet row → N catalog products (the
  // real case: `Brazil, Caramelo - Natural` carries two roasts in ONE row).
  // The import refreshes EVERY target of a (normalized_name, roastery) key,
  // creates nothing, and never flags the targets as duplicates; `roast_type`
  // is ADMIN-owned on split targets. `sheet_name` keeps the admin's original
  // casing for display; matching always uses the normalized pair (the ONE
  // helpers/catalog.js home).
  //
  // ⚠ The UNIQUE lives INSIDE the CREATE (the GA-T5 lesson — never a
  // separately-created index in a swallowing try/catch). The FK CASCADE relies
  // on `foreign_keys = ON` (set above, the GSO-T9 precedent) and covers the
  // catalog DELETE route: a deleted product's mappings must not dangle. The
  // MERGE tool does NOT lean on it — it TRANSFERS the source's mappings to the
  // surviving row (deduped) inside its own transaction, because cascading them
  // away would silently shrink a sheet row's target set (catalog-merge.js).
  db.run(`
    CREATE TABLE IF NOT EXISTS catalog_import_splits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sheet_name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      roastery TEXT NOT NULL,
      coffee_product_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(normalized_name, roastery, coffee_product_id),
      FOREIGN KEY (coffee_product_id) REFERENCES coffee_products(id) ON DELETE CASCADE
    )
  `);

  // Migration (PC-T13): the workbench "Ignorovať" flag. An explicit dismissal
  // for junk pending groups (sheet section headers etc.) — soft-delete does
  // NOT help because CANDIDATE_SQL has no `active` filter. House try/catch
  // ALTER; the ONLY writers are the /migration/ignore + /migration/unignore
  // endpoints, one column, one transaction.
  try {
    db.run('ALTER TABLE products ADD COLUMN migration_ignored INTEGER DEFAULT 0');
  } catch (e) {
    // Column already exists, ignore
  }

  // ===================================================================
  // The notification OUTBOX (DP-T1, 16 §UC-DP-002). Column list copied
  // VERBATIM from `docs/specification/01-architecture.md` §Roadmap October 2026
  // additions — same names, same order, same three CHECK lists.
  //
  // ⚠ THIS ROW DECLARES THE TABLE AND NOTHING ELSE. There is no writer yet:
  // DP-T3 (hand-over) is the first, and `body` / `phone_e164` are NULLABLE
  // precisely because it writes them as NULL (§UC-DP-008). ~~No index either —
  // §UC-DP-002 requires none and module 21 may add one on (status, channel).~~
  // → SUPERSEDED by WA-T1: three indexes now follow the table (see the
  // „RESOLVED BY WA-T1" block below).
  //
  // ~~⚠ MODULE 21 (WA-T1) OWNS EVERY LATER COLUMN AND ADDS THEM WITH ITS OWN
  // try/catch ALTERs — `sent_via`, its indexes, the partial unique
  // `idx_notifications_queued_once`. It must NOT re-declare this CREATE: this
  // table will already exist on every deployed database by then, so a second
  // CREATE would be a silent no-op and the columns would exist only on fresh
  // files (the exact trap the `handed_over_at` ALTERs above avoid).~~
  // → SUPERSEDED by WA-T1: the CREATE is now the FULL module-21 shape
  // (`notificationsTableSql()`), and the two new columns ALSO arrive by ALTER,
  // so fresh and deployed files converge (see the „RESOLVED BY WA-T1" block).
  //
  // ⚠ AND THREE THINGS THAT ARE *NOT* ALTERs. Module 21's own table definition
  // (`21-whatsapp-notifications.md` §Data model) differs from this CREATE in
  // exactly three ways, and SQLite can express NONE of them as a plain
  // `ALTER TABLE` on an existing column. Each one needs either the
  // table-RECREATE pattern this file already uses (`order_items`,
  // `order_cycles` — copy into a `_new` table, rename) or a concession from
  // module 21. Enumerated here in full, at the point of statement, because a
  // comment that exists to warn a future row is the worst possible place to
  // list only one of three:
  //
  //   1. CHECK WIDENING — `recipient_kind` gains `'admin'` (the UC-WA-012 test
  //      message). A CHECK list cannot be extended in place.
  //   2. TWO COLUMNS MODULE 21 DECLARES **NOT NULL** AND THIS CREATE SHIPS
  //      NULLABLE: `segment_key` and `body`. ⚠ The nullability is CORRECT and
  //      spec-mandated, not an oversight: module 16 enqueues rows with
  //      `body IS NULL` (16 §UC-DP-008 — the API renders nothing and sends
  //      nothing; module 21's composer fills the text later), and those rows
  //      exist in the database from DP-T3 onwards. So module 21 either keeps
  //      them nullable and enforces NOT NULL in its own writer, or rebuilds the
  //      table AFTER backfilling every module-16 row. A bare
  //      `ALTER … ADD COLUMN … NOT NULL` does not apply to an existing column
  //      at all.
  //   3. THREE FOREIGN KEYS module 21 declares and this CREATE omits:
  //      `cycle_id → order_cycles`, `order_id → orders`,
  //      `guest_order_id → guest_orders`. An FK cannot be added to an existing
  //      column — only a recreate can. They are omitted here deliberately: with
  //      `foreign_keys = ON` an FK also decides CASCADE behaviour (does deleting
  //      a cycle delete its outbox history?), which is module 21's call to make,
  //      not a foundation row's.
  //
  // `recipient_id` stays FK-free permanently, and for a different reason from
  // the three above: it is POLYMORPHIC (`friends.id` / `guest_orders.id` /
  // `guest_waitlist.id`, and NULL for `'admin'`), so there is no single table it
  // could point at. Module 21's own table agrees on that one.
  //
  // ⚠⚠ RESOLVED BY WA-T1 (module 21, orchestrator decisions 2026-10-22) — the three
  // non-ALTER differences above, one by one:
  //   1. CHECK WIDENING ⇒ the table-RECREATE below, guarded on the STORED
  //      `sqlite_master.sql` lacking `'admin'` (a no-op on every later boot), every
  //      row and every id preserved, `sqlite_sequence` carried over so a deleted top
  //      id is never re-issued.
  //   2. `segment_key` / `body` STAY NULLABLE — ~~module 16 writes `body = NULL` rows
  //      (§UC-DP-008) and keeps doing so~~ → WA-T4: the hand-over hook renders every
  //      body at enqueue (`helpers/outbox.js`); only PRE-WA-T4 legacy rows hold NULL,
  //      and WA-T5's release must refuse them (learnings 15 §WA-T4). Module 21's
  //      writers enforce non-NULL themselves.
  //   3. NO FOREIGN KEYS, permanently: `DELETE /cycles/:id` exists, and an FK would
  //      either block it or CASCADE away outbox history. Neither is wanted.
  // The CREATE below is therefore the FULL module-21 shape (a fresh database never
  // needs the recreate), the two new columns ALSO arrive by try/catch ALTER (so a
  // pre-WA-T1 table converges on the same column ORDER: the DP-T1 sixteen, then
  // `sent_via`, then `email`), and the indexes are (re)created AFTER the recreate,
  // because `DROP TABLE` drops them.
  // ===================================================================
  db.run(notificationsTableSql('IF NOT EXISTS notifications'));

  // ⚠ ORDERING: these ALTERs sit BEFORE the recreate on purpose. The recreate copies
  // a HARD-CODED column list (`NOTIFICATION_COLUMNS`), so every column in that list
  // must already exist on the old table when it fires — the `_check_test` lesson for
  // `order_cycles`, inverted. A FUTURE column goes into `notificationsTableSql`, into
  // `NOTIFICATION_COLUMNS` and into an ALTER placed HERE, above the recreate.
  try {
    db.run("ALTER TABLE notifications ADD COLUMN sent_via TEXT CHECK (sent_via IN ('bot','wa_me','email'))");
  } catch (e) {
    // Column already exists, ignore
  }
  try {
    db.run('ALTER TABLE notifications ADD COLUMN email TEXT');
  } catch (e) {
    // Column already exists, ignore
  }
  // WA-T5 (21 §UC-WA-008, orchestrator decision 1): the release gate's answer, stored
  // per row at EVERY render — a JSON array of the literal placeholder tokens the
  // template left unresolved for that recipient (`'[]'` = fully resolved). NULL = never
  // computed (a pre-WA-T5 row): release treats it as unresolved. Above the recreate, in
  // `notificationsTableSql` and in `NOTIFICATION_COLUMNS` — the three-place rule.
  try {
    db.run('ALTER TABLE notifications ADD COLUMN unresolved TEXT');
  } catch (e) {
    // Column already exists, ignore
  }

  // The CHECK widening (`recipient_kind` += 'admin', the UC-WA-012 test message).
  // LOGGED, never silent: a skipped recreate leaves a table that refuses the test
  // message, and that must be visible in the server log.
  try {
    const stored = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notifications'"
    ).get();
    if (stored && !String(stored.sql).includes("'admin'")) {
      const cols = NOTIFICATION_COLUMNS.join(', ');
      bdb.transaction(() => {
        const seq = bdb.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'notifications'").get();
        bdb.exec('DROP TABLE IF EXISTS notifications_new');
        bdb.exec(notificationsTableSql('notifications_new'));
        bdb.exec(`INSERT INTO notifications_new (${cols}) SELECT ${cols} FROM notifications`);
        bdb.exec('DROP TABLE notifications');
        bdb.exec('ALTER TABLE notifications_new RENAME TO notifications');
        // AUTOINCREMENT's high-water mark: the copy only knows the highest SURVIVING
        // id, and `cancelForUnHandOver` deletes rows — so carry the old mark over.
        if (seq) {
          bdb.prepare("DELETE FROM sqlite_sequence WHERE name = 'notifications'").run();
          bdb.prepare(
            "INSERT INTO sqlite_sequence (name, seq) VALUES ('notifications', MAX(?, COALESCE((SELECT MAX(id) FROM notifications), 0)))"
          ).run(seq.seq);
        }
      })();
    }
  } catch (e) {
    console.error('Migration error (notifications recipient_kind admin):', e.message);
  }

  // 21 §UC-WA-001 indexes — each its OWN try/catch, LOGGED (the GA-T1 / GA-T5
  // lessons at idx_friends_google_sub). `idx_notifications_queued_once` is the
  // DB-level half of enqueue idempotency: one QUEUED row per (template, recipient,
  // cycle). It is PARTIAL — a released/sent/failed/skipped row never blocks a new
  // queued one — and SQLite unique indexes ignore NULLs, so `'admin'` test rows
  // (recipient_id NULL) never collide. Writers translate the constraint, never 500:
  // `helpers/outbox.js isQueuedOnceConflict()`.
  for (const [name, sql] of [
    ['idx_notifications_status', 'CREATE INDEX IF NOT EXISTS idx_notifications_status ON notifications(status)'],
    ['idx_notifications_group', 'CREATE INDEX IF NOT EXISTS idx_notifications_group ON notifications(cycle_id, segment_key)'],
    ['idx_notifications_queued_once',
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_queued_once ON notifications(template_key, recipient_kind, recipient_id, cycle_id) WHERE status = 'queued'"],
  ]) {
    try {
      db.run(sql);
    } catch (e) {
      console.error(`Migration error (${name}):`, e.message);
    }
  }

  // WA-T4 — DP-T3's hook rows onto 21's segment-key grammar (one-time, idempotent).
  rekeyLegacyHandOverRows();
  // WA-T5 — `unresolved` for rows written before the column existed (idempotent).
  backfillNotificationUnresolved();

  migrateAdminSessions();
}

// Admin sessions, ONE ROW PER DEVICE (PO 2026-11-12). Replaces the single
// `settings('admin_token')` row, whose `INSERT OR REPLACE` meant every login — the
// iPhone's, the Mac's, a Google one — logged every other device out (the prod log
// showed 22 alternating logins in 12 days). Only the SHA-256 of a token is stored
// (`hashLoginToken`, as for magic-link tokens): a copied database file opens nothing.
// `routes/admin.js` mints / ends rows, `middleware/admin-auth.js` reads them.
function migrateAdminSessions() {
  bdb.exec(`
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // One-time carry-over of the legacy row, so the deploy logs nobody out. Its own
  // expiry is kept (no extension). The legacy row is deleted either way — an
  // unreadable one opened nothing before and must not linger as a credential.
  try {
    const legacy = bdb.prepare("SELECT value FROM settings WHERE key = 'admin_token'").get();
    if (!legacy) return;
    let parsed = null;
    try { parsed = JSON.parse(legacy.value); } catch { parsed = null; }
    bdb.transaction(() => {
      if (parsed && typeof parsed.token === 'string' && parsed.token
          && Number.isFinite(parsed.expiry) && parsed.expiry > Date.now()) {
        bdb.prepare('INSERT OR IGNORE INTO admin_sessions (token_hash, expires_at) VALUES (?, ?)')
          .run(hashLoginToken(parsed.token), parsed.expiry);
      }
      bdb.prepare("DELETE FROM settings WHERE key = 'admin_token'").run();
    })();
  } catch (e) {
    console.error('Migration error (admin_sessions carry-over):', e.message);
  }
}

// ── The outbox table's ONE definition (WA-T1) ───────────────────────────────────
// Used by the fresh CREATE and by the CHECK-widening recreate, so the two paths
// cannot drift. `target` is `'IF NOT EXISTS notifications'` or `'notifications_new'`.
// Column ORDER is the contract the ALTER path also produces: DP-T1's sixteen, then
// `sent_via`, then `email`, then `unresolved` (WA-T5) (`NOTIFICATION_COLUMNS` below,
// same order).
function notificationsTableSql(target) {
  return `
    CREATE TABLE ${target} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL CHECK (channel IN ('whatsapp','email')),
      template_key TEXT NOT NULL,
      segment_key TEXT,
      recipient_kind TEXT NOT NULL CHECK (recipient_kind IN ('friend','guest','waitlist','admin')),
      recipient_id INTEGER,
      phone_e164 TEXT,
      body TEXT,
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','released','sent','failed','skipped')),
      cycle_id INTEGER,
      order_id INTEGER,
      guest_order_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      released_at DATETIME,
      sent_at DATETIME,
      error TEXT,
      sent_via TEXT CHECK (sent_via IN ('bot','wa_me','email')),
      email TEXT,
      unresolved TEXT
    )
  `;
}

const NOTIFICATION_COLUMNS = [
  'id', 'channel', 'template_key', 'segment_key', 'recipient_kind', 'recipient_id',
  'phone_e164', 'body', 'status', 'cycle_id', 'order_id', 'guest_order_id',
  'created_at', 'released_at', 'sent_at', 'error', 'sent_via', 'email', 'unresolved',
];

// ── The one-time `unresolved` BACK-FILL (WA-T5, orchestrator decision 1) ─────────────
// Rows written before WA-T5 have `unresolved IS NULL`, which release reads as BLOCKED.
// For a row whose `body` exists, the answer is computed here by the RESCAN
// (`helpers/outbox-scan.js scanPlaceholders()` — the spec's `/\{[^{}\s]{1,40}\}/`),
// because the template + vars the row was rendered from are not at hand at boot. The
// rescan can only OVER-block (a value carrying braces), never under-block — every literal
// placeholder the template left is still in the text. A `body IS NULL` row (DP-T3's
// legacy shape) is left NULL on purpose: there is nothing to scan, and it stays blocked
// until a rerender renders it (learnings 15 §WA-T4 decision 7 / §WA-T5).
// Idempotent: only `unresolved IS NULL AND body IS NOT NULL` rows are touched, and
// every UPDATE re-asserts both. LOGGED, never thrown.
function backfillNotificationUnresolved() {
  try {
    const rows = bdb.prepare(
      'SELECT id, body FROM notifications WHERE unresolved IS NULL AND body IS NOT NULL'
    ).all();
    if (rows.length === 0) return;
    const update = bdb.prepare(
      'UPDATE notifications SET unresolved = ? WHERE id = ? AND unresolved IS NULL AND body IS NOT NULL'
    );
    bdb.transaction(() => {
      for (const row of rows) update.run(unresolvedColumn(scanPlaceholders(row.body)), row.id);
    })();
    console.log(`[outbox] back-filled notifications.unresolved for ${rows.length} row(s)`);
  } catch (e) {
    console.error('Migration error (notifications unresolved back-fill):', e.message);
  }
}

// ── The one-time RE-KEY of DP-T3's hook rows (WA-T4, 21 §UC-WA-005/006) ─────────────
// DP-T3 wrote `segment_key` = `loc<id>` / `packeta` / `host:<id>`: outside 21's grammar
// (`/^[a-z_]+(:[A-Za-z0-9-]+)*$/`), so those groups had no title and their rows 400'd on
// the validated `GET /api/notifications` (learnings 15 §WA-T3). Each such row is re-keyed
// to `handed_over:pickup:<loc>:<date>` / `handed_over:packeta:<date>` /
// `host_guests:<host>:<date>` through `segment-keys.js legacyHandOverSegmentKey()` —
// the SAME `handOverSegmentKey()` the live hook uses (schema.js cannot import
// segments.js: that module imports this one).
//   • The TARGET stays what was frozen into the key: a `loc<id>` naming a since-deleted
//     pickup point keeps its group and loses only its label (FUP-T23's rule — never
//     drop the message). Only the DATE is new.
//   • The date: a `queued` row takes its party's CURRENT `handed_over_at` first (the
//     reversal deletes queued rows, so a surviving queued row's party stamp IS the
//     hand-over that minted it — and it is what `buildSegment()` regroups by), then the
//     row's `created_at`; every other status is HISTORY and takes `created_at` first
//     (the party may since have been un-handed or handed over again), then the party
//     stamp. All UTC, converted to the Europe/Bratislava day.
//   • No usable date at all ⇒ `legacy_handover:<old key, ':' → '-'>` — grammatical, the
//     group kept, never dropped.
//   • `body` / `phone_e164` / `email` are NOT back-filled here: rendering needs the
//     templates + recipient reader (`helpers/segments.js`), which this module cannot
//     import. A legacy `queued` row keeps `body = NULL` until WA-T5's rerender, and
//     WA-T5's release MUST treat a NULL body as unresolved (never send it) — recorded
//     in learnings 15 §WA-T4.
// Idempotent by construction: only the three legacy shapes are selected, and no new key
// has one of them. Each row is an UPDATE guarded by its old key. LOGGED, never thrown.
function rekeyLegacyHandOverRows() {
  try {
    const rows = bdb.prepare(`
      SELECT n.id, n.segment_key, n.status, n.created_at,
             (SELECT o.handed_over_at FROM orders o WHERE n.order_id IS NOT NULL AND o.id = n.order_id) AS order_stamp,
             (SELECT g.handed_over_at FROM guest_orders g WHERE n.guest_order_id IS NOT NULL AND g.id = n.guest_order_id) AS guest_stamp
        FROM notifications n
       WHERE n.segment_key = 'packeta' OR n.segment_key LIKE 'loc%' OR n.segment_key LIKE 'host:%'
    `).all().filter((row) => isLegacyHandOverKey(row.segment_key));
    if (rows.length === 0) return;
    const update = bdb.prepare('UPDATE notifications SET segment_key = ? WHERE id = ? AND segment_key = ?');
    bdb.transaction(() => {
      for (const row of rows) {
        const partyStamp = row.order_stamp || row.guest_stamp || null;
        const stamps = row.status === 'queued' ? [partyStamp, row.created_at] : [row.created_at, partyStamp];
        update.run(legacyHandOverSegmentKey(row.segment_key, stamps), row.id, row.segment_key);
      }
    })();
    console.log(`[outbox] re-keyed ${rows.length} DP-T3 hand-over row(s) onto the 21 segment grammar`);
  } catch (e) {
    console.error('Migration error (notifications legacy segment_key re-key):', e.message);
  }
}

// ── The one-time `phone_e164` back-fill (WA-T1, 21 §UC-WA-001 rule 3) ───────────
// See the call site in initDb. Reads only `phone_e164 IS NULL` rows, writes only
// `phone_e164`, and only when `toE164()` normalises — so it is idempotent and never
// touches the phone as entered. LOGGED, not thrown: a back-fill that fails must not
// stop the API from booting (every row it missed is retried on the next boot).
function backfillPhoneE164() {
  const targets = [
    ['friends', 'phone'],
    ['guest_orders', 'guest_phone'],
  ];
  for (const [table, phoneColumn] of targets) {
    try {
      const rows = bdb.prepare(
        `SELECT id, ${phoneColumn} AS phone FROM ${table} WHERE phone_e164 IS NULL AND ${phoneColumn} IS NOT NULL`
      ).all();
      const update = bdb.prepare(`UPDATE ${table} SET phone_e164 = ? WHERE id = ? AND phone_e164 IS NULL`);
      bdb.transaction(() => {
        for (const row of rows) {
          const e164 = toE164(row.phone);
          if (e164) update.run(e164, row.id);
        }
      })();
    } catch (e) {
      console.error(`Migration error (${table}.phone_e164 back-fill):`, e.message);
    }
  }
}

// Retained as a no-op for backward compatibility. better-sqlite3 persists every
// statement to the WAL immediately, so there is no explicit whole-file save.
function saveDb() {}

// Query helpers (same external API as before, now backed by better-sqlite3).
// Params arrive as an array from db.all/get/run(sql, params) and are spread into
// the prepared statement; prepare(sql).run/get/all(...params) pass through.
const dbHelpers = {
  all(sql, params = []) {
    return bdb.prepare(sql).all(...params);
  },

  get(sql, params = []) {
    return bdb.prepare(sql).get(...params) ?? null;
  },

  run(sql, params = []) {
    const r = bdb.prepare(sql).run(...params);
    return { lastInsertRowid: r.lastInsertRowid, changes: r.changes };
  },

  prepare(sql) {
    const stmt = bdb.prepare(sql);
    return {
      run: (...params) => {
        const r = stmt.run(...params);
        return { lastInsertRowid: r.lastInsertRowid, changes: r.changes };
      },
      get: (...params) => stmt.get(...params) ?? null,
      all: (...params) => stmt.all(...params),
    };
  },

  // better-sqlite3 transactions are synchronous and roll back on throw.
  transaction(fn) {
    return bdb.transaction(fn);
  },

  exec(sql) {
    bdb.exec(sql);
  },
};

// Initialize and export
initDb();

export default dbHelpers;
export {
  // PC-T10 (12 §UC-PC-014): the resolved DB file path — helpers/image-store.js
  // derives the uploads directory from it (a SIBLING of the SQLite file).
  dbPath,
  saveDb,
  generateUid,
  generateInviteCode,
  generateGuestToken,
  generateTempPassword,
  generateLoginToken,
  hashLoginToken,
  LOGIN_TOKEN_TTL_MS,
};
