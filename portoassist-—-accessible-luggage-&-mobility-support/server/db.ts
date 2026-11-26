import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import path from 'node:path';

const dbPath = path.resolve(process.cwd(), 'portoassist.db');
export const db = new Database(dbPath);

db.pragma('journal_mode = DELETE');
db.pragma('synchronous = FULL');
db.pragma('foreign_keys = ON');

export function hashPassword(password: string): string {
  return bcrypt.hashSync(password, 10);
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (storedHash.startsWith('$2a$') || storedHash.startsWith('$2b$') || storedHash.startsWith('$2y$')) {
    return bcrypt.compareSync(password, storedHash);
  }
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

export function initializeDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('PASSENGER', 'HELPER')),
      preferred_language TEXT NOT NULL DEFAULT 'en',
      account_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (account_status IN ('ACTIVE', 'BLOCKED')),
      reset_code TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS passengers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE,
      age INTEGER,
      accessibility_requirements TEXT,
      emergency_contact TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS helpers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE,
      avatar_url TEXT,
      languages_known TEXT NOT NULL,
      experience_years INTEGER NOT NULL DEFAULT 1,
      assistance_categories TEXT NOT NULL,
      current_location TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      gps_lat REAL,
      gps_lng REAL,
      gps_updated_at TEXT,
      max_bags INTEGER NOT NULL DEFAULT 6,
      max_weight_kg INTEGER NOT NULL DEFAULT 80,
      is_available INTEGER NOT NULL DEFAULT 0,
      is_online INTEGER NOT NULL DEFAULT 0,
      last_active_at TEXT,
      current_booking_id INTEGER,
      rating REAL NOT NULL DEFAULT 0,
      total_reviews INTEGER NOT NULL DEFAULT 0,
      completed_jobs INTEGER NOT NULL DEFAULT 0,
      verified_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (verified_status IN ('ACTIVE', 'BLOCKED')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_sessions (
      session_id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('PASSENGER', 'HELPER')),
      is_active INTEGER NOT NULL DEFAULT 1,
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_code TEXT NOT NULL UNIQUE,
      passenger_id INTEGER NOT NULL,
      passenger_name TEXT NOT NULL,
      passenger_phone TEXT NOT NULL,
      passenger_email TEXT NOT NULL,
      travel_type TEXT NOT NULL CHECK (travel_type IN ('Airport', 'Railway Station', 'Bus Station')),
      pickup_location TEXT NOT NULL,
      pickup_lat REAL NOT NULL,
      pickup_lng REAL NOT NULL,
      pickup_place_id TEXT,
      dropoff_location TEXT NOT NULL,
      dropoff_lat REAL NOT NULL,
      dropoff_lng REAL NOT NULL,
      dropoff_place_id TEXT,
      travel_date TEXT NOT NULL,
      travel_time TEXT NOT NULL,
      num_bags INTEGER NOT NULL DEFAULT 1,
      luggage_weight_kg REAL NOT NULL DEFAULT 10,
      num_passengers INTEGER NOT NULL DEFAULT 1,
      mobility_assistance INTEGER NOT NULL DEFAULT 0,
      wheelchair_assistance INTEGER NOT NULL DEFAULT 0,
      assistance_category TEXT,
      special_requirements TEXT,
      preferred_language TEXT NOT NULL DEFAULT 'en',
      distance_km REAL NOT NULL DEFAULT 1.5,
      estimated_duration_min INTEGER NOT NULL DEFAULT 30,
      luggage_type TEXT NOT NULL DEFAULT 'Medium' CHECK (luggage_type IN ('Small', 'Medium', 'Large')),
      additional_bags_count INTEGER NOT NULL DEFAULT 0,
      stops_count INTEGER NOT NULL DEFAULT 0,
      base_fare REAL NOT NULL,
      distance_fare REAL NOT NULL,
      luggage_fare REAL NOT NULL,
      stop_fare REAL NOT NULL DEFAULT 0,
      waiting_minutes INTEGER NOT NULL DEFAULT 0,
      waiting_fare REAL NOT NULL DEFAULT 0,
      mobility_fare REAL NOT NULL,
      extra_fare REAL NOT NULL,
      estimated_fare REAL NOT NULL,
      helper_payment REAL NOT NULL DEFAULT 25,
      fare_locked INTEGER NOT NULL DEFAULT 1,
      revised_fare REAL,
      revised_helper_payment REAL,
      revised_fare_status TEXT NOT NULL DEFAULT 'NONE' CHECK (revised_fare_status IN ('NONE', 'PENDING_APPROVAL', 'APPROVED', 'DECLINED')),
      last_assignment_outcome TEXT NOT NULL DEFAULT 'NONE' CHECK (last_assignment_outcome IN ('NONE', 'REJECTED', 'EXPIRED')),
      assigned_helper_id INTEGER REFERENCES helpers(id) ON DELETE SET NULL,
      helper_accepted_at TEXT,
      cancelled_at TEXT,
      cancellation_reason TEXT,
      cancellation_fee REAL NOT NULL DEFAULT 0,
      cancellation_policy_accepted INTEGER NOT NULL DEFAULT 0,
      cancellation_charge_status TEXT NOT NULL DEFAULT 'NONE' CHECK (cancellation_charge_status IN ('NONE', 'WAIVED', 'CHARGED', 'PAID_SIMULATED', 'REFUNDED')),
      payment_method TEXT NOT NULL CHECK (payment_method IN ('UPI', 'CASH')),
      status TEXT NOT NULL DEFAULT 'Booking Requested' CHECK (status IN (
        'Booking Requested',
        'Searching for Helper',
        'Helper Assigned',
        'Helper Accepted',
        'Helper On the Way',
        'Helper Arrived',
        'Assistance Started',
        'Assistance Completed',
        'Booking Cancelled'
      )),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (passenger_id) REFERENCES passengers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS booking_stops (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL,
      stop_order INTEGER NOT NULL,
      address TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      place_id TEXT,
      FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS helper_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL,
      helper_id INTEGER NOT NULL,
      assignment_type TEXT NOT NULL DEFAULT 'AUTO' CHECK (assignment_type IN ('AUTO', 'MANUAL')),
      match_score REAL NOT NULL DEFAULT 0,
      eta_minutes INTEGER NOT NULL DEFAULT 5,
      distance_km REAL NOT NULL DEFAULT 0.5,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'TIMEOUT', 'EXPIRED', 'COMPLETED', 'CANCELLED')),
      assigned_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT,
      responded_at TEXT,
      FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE,
      FOREIGN KEY (helper_id) REFERENCES helpers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS pricing_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      base_booking_charge REAL NOT NULL DEFAULT 20,
      distance_rate_per_km REAL NOT NULL DEFAULT 5,
      included_bags INTEGER NOT NULL DEFAULT 2,
      extra_bag_charge REAL NOT NULL DEFAULT 5,
      stop_charge REAL NOT NULL DEFAULT 10,
      free_waiting_minutes INTEGER NOT NULL DEFAULT 10,
      waiting_rate_per_minute REAL NOT NULL DEFAULT 2,
      helper_base_payment REAL NOT NULL DEFAULT 25,
      helper_minimum_payment REAL NOT NULL DEFAULT 25,
      helper_distance_rate_per_km REAL NOT NULL DEFAULT 3.5,
      helper_included_bags INTEGER NOT NULL DEFAULT 2,
      helper_extra_bag_payment REAL NOT NULL DEFAULT 4,
      helper_stop_payment REAL NOT NULL DEFAULT 5,
      request_expiration_seconds INTEGER NOT NULL DEFAULT 90,
      cancellation_policy_enabled INTEGER NOT NULL DEFAULT 1,
      cancellation_after_accept_multiplier REAL NOT NULL DEFAULT 2.0,
      cancellation_after_travel_multiplier REAL NOT NULL DEFAULT 2.0,
      cancellation_legal_max_cap REAL,
      cancellation_policy_version TEXT NOT NULL DEFAULT 'v1',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    INSERT OR IGNORE INTO pricing_config (id) VALUES (1);

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL UNIQUE,
      amount REAL NOT NULL,
      method TEXT NOT NULL CHECK (method IN ('UPI', 'CASH')),
      upi_id TEXT,
      transaction_ref TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID_SIMULATED', 'CASH_DUE', 'REFUNDED')),
      paid_at TEXT,
      FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL UNIQUE,
      passenger_id INTEGER NOT NULL,
      helper_id INTEGER NOT NULL,
      rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE,
      FOREIGN KEY (passenger_id) REFERENCES passengers(id) ON DELETE CASCADE,
      FOREIGN KEY (helper_id) REFERENCES helpers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      booking_id INTEGER,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS otp_verification (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL UNIQUE,
      otp_code TEXT NOT NULL,
      qr_token TEXT NOT NULL,
      is_verified INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      verified_at TEXT,
      verified_by_helper_id INTEGER,
      FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE,
      FOREIGN KEY (verified_by_helper_id) REFERENCES helpers(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS support_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      booking_id INTEGER,
      category TEXT NOT NULL,
      subject TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED')),
      admin_response TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS account_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reporter_user_id INTEGER NOT NULL,
      reported_user_id INTEGER NOT NULL,
      booking_id INTEGER,
      reason TEXT NOT NULL,
      details TEXT,
      action_taken TEXT NOT NULL DEFAULT 'LOGGED',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (reporter_user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (reported_user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS user_blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      blocker_user_id INTEGER NOT NULL,
      blocked_user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(blocker_user_id, blocked_user_id),
      FOREIGN KEY (blocker_user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (blocked_user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  // Drop legacy admin table and migrate legacy schema constraints cleanly if an existing DB file is loaded
  db.exec(`DROP TABLE IF EXISTS admin;`);

  const userCols = db.prepare(`PRAGMA table_info(users)`).all() as { name: string }[];
  if (!userCols.some((c) => c.name === 'account_status')) {
    db.exec(`ALTER TABLE users ADD COLUMN account_status TEXT NOT NULL DEFAULT 'ACTIVE'`);
  }

  const usersMeta = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='users'`).get() as { sql: string } | undefined;
  const helpersMeta = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='helpers'`).get() as { sql: string } | undefined;
  const bookingsMeta = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='bookings'`).get() as { sql: string } | undefined;
  const assignMeta = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='helper_assignments'`).get() as { sql: string } | undefined;

  const needsSchemaMigration =
    (usersMeta?.sql && usersMeta.sql.includes("'ADMIN'")) ||
    (helpersMeta?.sql && helpersMeta.sql.includes("'PENDING'")) ||
    (bookingsMeta?.sql &&
      (!bookingsMeta.sql.includes("'Searching for Helper'") ||
        !bookingsMeta.sql.includes("'Helper Arrived'"))) ||
    (assignMeta?.sql && (!assignMeta.sql.includes("'TIMEOUT'") || !assignMeta.sql.includes("'EXPIRED'")));

  if (needsSchemaMigration) {
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      db.exec(`DELETE FROM users WHERE role NOT IN ('PASSENGER', 'HELPER');`);

      if (usersMeta?.sql && usersMeta.sql.includes("'ADMIN'")) {
        db.exec(`
          CREATE TABLE users_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            full_name TEXT NOT NULL,
            email TEXT NOT NULL UNIQUE,
            phone TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('PASSENGER', 'HELPER')),
            preferred_language TEXT NOT NULL DEFAULT 'en',
            account_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (account_status IN ('ACTIVE', 'BLOCKED')),
            reset_code TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
          );
          INSERT INTO users_new (id, full_name, email, phone, password_hash, role, preferred_language, account_status, reset_code, created_at)
          SELECT id, full_name, email, phone, password_hash, role, preferred_language,
            COALESCE(account_status, 'ACTIVE'), reset_code, created_at
          FROM users;
          DROP TABLE users;
          ALTER TABLE users_new RENAME TO users;
        `);
      }

      if (helpersMeta?.sql && helpersMeta.sql.includes("'PENDING'")) {
        db.exec(`
          CREATE TABLE helpers_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL UNIQUE,
            avatar_url TEXT,
            languages_known TEXT NOT NULL,
            experience_years INTEGER NOT NULL DEFAULT 1,
            assistance_categories TEXT NOT NULL,
            current_location TEXT NOT NULL,
            lat REAL NOT NULL,
            lng REAL NOT NULL,
            max_bags INTEGER NOT NULL DEFAULT 6,
            max_weight_kg INTEGER NOT NULL DEFAULT 80,
            is_available INTEGER NOT NULL DEFAULT 1,
            rating REAL NOT NULL DEFAULT 5.0,
            total_reviews INTEGER NOT NULL DEFAULT 0,
            completed_jobs INTEGER NOT NULL DEFAULT 0,
            verified_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (verified_status IN ('ACTIVE', 'BLOCKED')),
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
          );
          INSERT INTO helpers_new (
            id, user_id, avatar_url, languages_known, experience_years, assistance_categories,
            current_location, lat, lng, max_bags, max_weight_kg, is_available, rating, total_reviews, completed_jobs, verified_status
          )
          SELECT id, user_id, avatar_url, languages_known, experience_years, assistance_categories,
            current_location, lat, lng, max_bags, max_weight_kg, is_available, rating, total_reviews, completed_jobs,
            CASE WHEN verified_status = 'SUSPENDED' THEN 'BLOCKED' ELSE 'ACTIVE' END
          FROM helpers;
          DROP TABLE helpers;
          ALTER TABLE helpers_new RENAME TO helpers;
        `);
      }

      if (
        bookingsMeta?.sql &&
        (!bookingsMeta.sql.includes("'Searching for Helper'") ||
          !bookingsMeta.sql.includes("'Helper Arrived'"))
      ) {
        const existingBCols = new Set(
          (db.prepare(`PRAGMA table_info(bookings)`).all() as { name: string }[]).map((c) => c.name)
        );
        const colOr = (col: string, fallbackSql: string) =>
          existingBCols.has(col) ? col : fallbackSql;

        db.exec(`
          CREATE TABLE bookings_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            booking_code TEXT NOT NULL UNIQUE,
            passenger_id INTEGER NOT NULL,
            passenger_name TEXT NOT NULL,
            passenger_phone TEXT NOT NULL,
            passenger_email TEXT NOT NULL,
            travel_type TEXT NOT NULL CHECK (travel_type IN ('Airport', 'Railway Station', 'Bus Station')),
            pickup_location TEXT NOT NULL,
            pickup_lat REAL NOT NULL,
            pickup_lng REAL NOT NULL,
            pickup_place_id TEXT,
            dropoff_location TEXT NOT NULL,
            dropoff_lat REAL NOT NULL,
            dropoff_lng REAL NOT NULL,
            dropoff_place_id TEXT,
            travel_date TEXT NOT NULL,
            travel_time TEXT NOT NULL,
            num_bags INTEGER NOT NULL DEFAULT 1,
            luggage_weight_kg REAL NOT NULL DEFAULT 10,
            num_passengers INTEGER NOT NULL DEFAULT 1,
            mobility_assistance INTEGER NOT NULL DEFAULT 0,
            wheelchair_assistance INTEGER NOT NULL DEFAULT 0,
            assistance_category TEXT,
            special_requirements TEXT,
            preferred_language TEXT NOT NULL DEFAULT 'en',
            distance_km REAL NOT NULL DEFAULT 1.5,
            estimated_duration_min INTEGER NOT NULL DEFAULT 30,
            luggage_type TEXT NOT NULL DEFAULT 'Medium' CHECK (luggage_type IN ('Small', 'Medium', 'Large')),
            additional_bags_count INTEGER NOT NULL DEFAULT 0,
            stops_count INTEGER NOT NULL DEFAULT 0,
            base_fare REAL NOT NULL,
            distance_fare REAL NOT NULL,
            luggage_fare REAL NOT NULL,
            stop_fare REAL NOT NULL DEFAULT 0,
            waiting_minutes INTEGER NOT NULL DEFAULT 0,
            waiting_fare REAL NOT NULL DEFAULT 0,
            mobility_fare REAL NOT NULL,
            extra_fare REAL NOT NULL,
            estimated_fare REAL NOT NULL,
            helper_payment REAL NOT NULL DEFAULT 25,
            fare_locked INTEGER NOT NULL DEFAULT 1,
            revised_fare REAL,
            revised_helper_payment REAL,
            revised_fare_status TEXT NOT NULL DEFAULT 'NONE' CHECK (revised_fare_status IN ('NONE', 'PENDING_APPROVAL', 'APPROVED', 'DECLINED')),
            last_assignment_outcome TEXT NOT NULL DEFAULT 'NONE' CHECK (last_assignment_outcome IN ('NONE', 'REJECTED', 'EXPIRED')),
            assigned_helper_id INTEGER REFERENCES helpers(id) ON DELETE SET NULL,
            helper_accepted_at TEXT,
            cancelled_at TEXT,
            cancellation_reason TEXT,
            cancellation_fee REAL NOT NULL DEFAULT 0,
            cancellation_policy_accepted INTEGER NOT NULL DEFAULT 0,
            cancellation_charge_status TEXT NOT NULL DEFAULT 'NONE' CHECK (cancellation_charge_status IN ('NONE', 'WAIVED', 'CHARGED', 'PAID_SIMULATED', 'REFUNDED')),
            payment_method TEXT NOT NULL CHECK (payment_method IN ('UPI', 'CASH')),
            status TEXT NOT NULL DEFAULT 'Booking Requested' CHECK (status IN (
              'Booking Requested',
              'Searching for Helper',
              'Helper Assigned',
              'Helper Accepted',
              'Helper On the Way',
              'Helper Arrived',
              'Assistance Started',
              'Assistance Completed',
              'Booking Cancelled'
            )),
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            FOREIGN KEY (passenger_id) REFERENCES passengers(id) ON DELETE CASCADE
          );
          INSERT INTO bookings_new (
            id, booking_code, passenger_id, passenger_name, passenger_phone, passenger_email,
            travel_type, pickup_location, pickup_lat, pickup_lng, pickup_place_id,
            dropoff_location, dropoff_lat, dropoff_lng, dropoff_place_id,
            travel_date, travel_time, num_bags, luggage_weight_kg, num_passengers,
            mobility_assistance, wheelchair_assistance, assistance_category, special_requirements, preferred_language,
            distance_km, estimated_duration_min, luggage_type, additional_bags_count, stops_count,
            base_fare, distance_fare, luggage_fare, stop_fare, waiting_minutes, waiting_fare,
            mobility_fare, extra_fare, estimated_fare, helper_payment, fare_locked,
            revised_fare, revised_helper_payment, revised_fare_status, last_assignment_outcome, assigned_helper_id,
            helper_accepted_at, cancelled_at, cancellation_reason, cancellation_fee, cancellation_policy_accepted, cancellation_charge_status,
            payment_method, status, created_at, updated_at
          )
          SELECT
            id, booking_code, passenger_id, passenger_name, passenger_phone, passenger_email,
            travel_type, pickup_location, pickup_lat, pickup_lng, ${colOr('pickup_place_id', 'NULL')},
            dropoff_location, dropoff_lat, dropoff_lng, ${colOr('dropoff_place_id', 'NULL')},
            travel_date, travel_time, num_bags, luggage_weight_kg, num_passengers,
            mobility_assistance, wheelchair_assistance, ${colOr('assistance_category', 'NULL')}, special_requirements, preferred_language,
            distance_km, estimated_duration_min, ${colOr('luggage_type', "'Medium'")}, ${colOr('additional_bags_count', '0')}, ${colOr('stops_count', '0')},
            base_fare, distance_fare, luggage_fare, ${colOr('stop_fare', '0')}, ${colOr('waiting_minutes', '0')}, ${colOr('waiting_fare', '0')},
            mobility_fare, extra_fare, estimated_fare, ${colOr('helper_payment', '25')}, ${colOr('fare_locked', '1')},
            ${colOr('revised_fare', 'NULL')}, ${colOr('revised_helper_payment', 'NULL')}, ${colOr('revised_fare_status', "'NONE'")}, ${colOr('last_assignment_outcome', "'NONE'")}, ${colOr('assigned_helper_id', 'NULL')},
            ${colOr('helper_accepted_at', 'NULL')}, ${colOr('cancelled_at', 'NULL')}, ${colOr('cancellation_reason', 'NULL')}, ${colOr('cancellation_fee', '0')}, ${colOr('cancellation_policy_accepted', '0')}, ${colOr('cancellation_charge_status', "'NONE'")},
            payment_method, status, created_at, updated_at
          FROM bookings;
          DROP TABLE bookings;
          ALTER TABLE bookings_new RENAME TO bookings;
        `);
      }

      if (assignMeta?.sql && (!assignMeta.sql.includes("'TIMEOUT'") || !assignMeta.sql.includes("'EXPIRED'"))) {
        const hasExpiresAt = (db.prepare(`PRAGMA table_info(helper_assignments)`).all() as { name: string }[]).some(
          (c) => c.name === 'expires_at'
        );
        db.exec(`
          CREATE TABLE helper_assignments_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            booking_id INTEGER NOT NULL,
            helper_id INTEGER NOT NULL,
            assignment_type TEXT NOT NULL DEFAULT 'AUTO' CHECK (assignment_type IN ('AUTO', 'MANUAL')),
            match_score REAL NOT NULL DEFAULT 0,
            eta_minutes INTEGER NOT NULL DEFAULT 5,
            distance_km REAL NOT NULL DEFAULT 0.5,
            status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'TIMEOUT', 'EXPIRED', 'COMPLETED', 'CANCELLED')),
            assigned_at TEXT NOT NULL DEFAULT (datetime('now')),
            expires_at TEXT,
            responded_at TEXT,
            FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE,
            FOREIGN KEY (helper_id) REFERENCES helpers(id) ON DELETE CASCADE
          );
          INSERT INTO helper_assignments_new (
            id, booking_id, helper_id, assignment_type, match_score, eta_minutes, distance_km, status, assigned_at, expires_at, responded_at
          )
          SELECT id, booking_id, helper_id, assignment_type, match_score, eta_minutes, distance_km, status, assigned_at,
            ${hasExpiresAt ? 'expires_at' : 'NULL'}, responded_at
          FROM helper_assignments;
          DROP TABLE helper_assignments;
          ALTER TABLE helper_assignments_new RENAME TO helper_assignments;
        `);
      }
    })();
    db.pragma('foreign_keys = ON');
  }

  // Ensure new Google Place ID, dynamic pricing, luggage, and revision columns exist on pre-existing databases
  const bookingCols = db.prepare(`PRAGMA table_info(bookings)`).all() as { name: string }[];
  const colNames = new Set(bookingCols.map((c) => c.name));
  if (!colNames.has('pickup_place_id')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN pickup_place_id TEXT`);
  }
  if (!colNames.has('dropoff_place_id')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN dropoff_place_id TEXT`);
  }
  if (!colNames.has('assistance_category')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN assistance_category TEXT`);
  }
  if (!colNames.has('luggage_type')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN luggage_type TEXT NOT NULL DEFAULT 'Medium'`);
  }
  if (!colNames.has('additional_bags_count')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN additional_bags_count INTEGER NOT NULL DEFAULT 0`);
  }
  if (!colNames.has('stops_count')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN stops_count INTEGER NOT NULL DEFAULT 0`);
  }
  if (!colNames.has('stop_fare')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN stop_fare REAL NOT NULL DEFAULT 0`);
  }
  if (!colNames.has('waiting_minutes')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN waiting_minutes INTEGER NOT NULL DEFAULT 0`);
  }
  if (!colNames.has('waiting_fare')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN waiting_fare REAL NOT NULL DEFAULT 0`);
  }
  if (!colNames.has('helper_payment')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN helper_payment REAL NOT NULL DEFAULT 25`);
  }
  if (!colNames.has('fare_locked')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN fare_locked INTEGER NOT NULL DEFAULT 1`);
  }
  if (!colNames.has('revised_fare')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN revised_fare REAL`);
  }
  if (!colNames.has('revised_helper_payment')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN revised_helper_payment REAL`);
  }
  if (!colNames.has('revised_fare_status')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN revised_fare_status TEXT NOT NULL DEFAULT 'NONE'`);
  }
  if (!colNames.has('last_assignment_outcome')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN last_assignment_outcome TEXT NOT NULL DEFAULT 'NONE'`);
  }
  if (!colNames.has('assigned_helper_id')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN assigned_helper_id INTEGER REFERENCES helpers(id) ON DELETE SET NULL`);
    db.exec(`
      UPDATE bookings
      SET assigned_helper_id = (
        SELECT ha.helper_id
        FROM helper_assignments ha
        WHERE ha.booking_id = bookings.id
          AND ha.status NOT IN ('REJECTED', 'TIMEOUT', 'EXPIRED', 'CANCELLED')
        ORDER BY ha.id DESC
        LIMIT 1
      )
      WHERE assigned_helper_id IS NULL
    `);
  }

  if (!colNames.has('helper_accepted_at')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN helper_accepted_at TEXT`);
  }
  if (!colNames.has('cancelled_at')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN cancelled_at TEXT`);
  }
  if (!colNames.has('cancellation_reason')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN cancellation_reason TEXT`);
  }
  if (!colNames.has('cancellation_fee')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN cancellation_fee REAL NOT NULL DEFAULT 0`);
  }
  if (!colNames.has('cancellation_policy_accepted')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN cancellation_policy_accepted INTEGER NOT NULL DEFAULT 0`);
  }
  if (!colNames.has('cancellation_charge_status')) {
    db.exec(`ALTER TABLE bookings ADD COLUMN cancellation_charge_status TEXT NOT NULL DEFAULT 'NONE'`);
  }

  const pricingCols = db.prepare(`PRAGMA table_info(pricing_config)`).all() as { name: string }[];
  const pricingColNames = new Set(pricingCols.map((c) => c.name));
  if (!pricingColNames.has('cancellation_policy_enabled')) {
    db.exec(`ALTER TABLE pricing_config ADD COLUMN cancellation_policy_enabled INTEGER NOT NULL DEFAULT 1`);
  }
  if (!pricingColNames.has('cancellation_after_accept_multiplier')) {
    db.exec(`ALTER TABLE pricing_config ADD COLUMN cancellation_after_accept_multiplier REAL NOT NULL DEFAULT 2.0`);
  }
  if (!pricingColNames.has('cancellation_after_travel_multiplier')) {
    db.exec(`ALTER TABLE pricing_config ADD COLUMN cancellation_after_travel_multiplier REAL NOT NULL DEFAULT 2.0`);
  }
  if (!pricingColNames.has('cancellation_legal_max_cap')) {
    db.exec(`ALTER TABLE pricing_config ADD COLUMN cancellation_legal_max_cap REAL`);
  }
  if (!pricingColNames.has('cancellation_policy_version')) {
    db.exec(`ALTER TABLE pricing_config ADD COLUMN cancellation_policy_version TEXT NOT NULL DEFAULT 'v1'`);
  }

  const assignCols = db.prepare(`PRAGMA table_info(helper_assignments)`).all() as { name: string }[];
  if (!assignCols.some((c) => c.name === 'expires_at')) {
    db.exec(`ALTER TABLE helper_assignments ADD COLUMN expires_at TEXT`);
  }

  // Ensure real-time presence, heartbeat, GPS, and active booking columns exist on helpers
  const helperCols = db.prepare(`PRAGMA table_info(helpers)`).all() as { name: string }[];
  const helperColNames = new Set(helperCols.map((c) => c.name));
  if (!helperColNames.has('is_online')) {
    db.exec(`ALTER TABLE helpers ADD COLUMN is_online INTEGER NOT NULL DEFAULT 0`);
  }
  if (!helperColNames.has('last_active_at')) {
    db.exec(`ALTER TABLE helpers ADD COLUMN last_active_at TEXT`);
  }
  if (!helperColNames.has('current_booking_id')) {
    db.exec(`ALTER TABLE helpers ADD COLUMN current_booking_id INTEGER`);
  }
  if (!helperColNames.has('gps_lat')) {
    db.exec(`ALTER TABLE helpers ADD COLUMN gps_lat REAL`);
  }
  if (!helperColNames.has('gps_lng')) {
    db.exec(`ALTER TABLE helpers ADD COLUMN gps_lng REAL`);
  }
  if (!helperColNames.has('gps_updated_at')) {
    db.exec(`ALTER TABLE helpers ADD COLUMN gps_updated_at TEXT`);
  }

  // Purge any legacy hardcoded dummy/seeded accounts & sample bookings
  db.transaction(() => {
    db.prepare(
      `DELETE FROM bookings WHERE booking_code IN ('PA-2026-1041', 'PA-2026-1038', 'PA-2026-1042')`
    ).run();
    db.prepare(
      `DELETE FROM users WHERE LOWER(email) IN (
        'arjun.helper@portoassist.in',
        'lakshmi.helper@portoassist.in',
        'rohan.helper@portoassist.in',
        'ananya.rao@example.com',
        'mohan.sharma@example.com'
      )`
    ).run();
    db.prepare(
      `UPDATE helpers SET avatar_url = NULL WHERE avatar_url LIKE '%helper_avatar_arjun_%' OR avatar_url LIKE '%helper_avatar_lakshmi_%' OR avatar_url LIKE '%helper_avatar_rohan_%'`
    ).run();
    db.prepare(`UPDATE helpers SET rating = 0 WHERE total_reviews = 0`).run();
  })();
}
