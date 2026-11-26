import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import QRCode from 'qrcode';
import { db, hashPassword, verifyPassword } from './db.ts';
import {
  clearSessionCookie,
  createUserSession,
  extractTokenFromRequest,
  requireAuth,
  requireRole,
  revokeSessionByToken,
  setSessionCookie,
  signToken,
  verifyToken,
  type AuthenticatedRequest,
  type UserRole,
} from './auth.ts';
import {
  calculateCancellationQuote,
  calculateFare,
  getPricingConfig,
  haversineKm,
  normalizeLuggageType,
  type TravelType,
} from './services/fare.ts';
import { computeBookingRouteMetrics, computeHelperPickupMatrix, getMapsApiKey, isValidLatLng } from './services/maps.ts';
import {
  findMatchingHelpers,
  findMatchingHelpersWithDiagnostics,
  getAllRegisteredHelpersDirectory,
  getEligibleAvailableHelpers,
  isHelperBusyOrConflicting,
  sweepOfflineHelpers,
} from './services/matching.ts';
import { parseVoiceUtteranceWithGemini } from './services/voiceNlu.ts';
import { broadcastEvent } from './ws.ts';

export const apiRouter = Router();

function createNotification(
  userId: number,
  bookingId: number | null,
  type: string,
  title: string,
  message: string
) {
  if (bookingId !== null && type === 'NEW_ASSIGNMENT') {
    const existing = db
      .prepare(
        `SELECT * FROM notifications WHERE user_id = ? AND booking_id = ? AND type = 'NEW_ASSIGNMENT' LIMIT 1`
      )
      .get(userId, bookingId);
    if (existing) {
      return existing;
    }
  }

  const res = db
    .prepare(
      `INSERT INTO notifications (user_id, booking_id, type, title, message) VALUES (?, ?, ?, ?, ?)`
    )
    .run(userId, bookingId, type, title, message);

  const notif = db.prepare('SELECT * FROM notifications WHERE id = ?').get(res.lastInsertRowid);
  broadcastEvent('notification:new', notif, [userId]);
  return notif;
}

function buildHelperAssignmentNotificationDetails(params: {
  bookingId: number;
  bookingCode: string;
  passengerName: string;
  pickupLocation: string;
  dropoffLocation: string;
  stopsCount?: number;
  distanceToPickupKm: number | null;
  numBags: number;
  luggageType?: string;
  assistanceRequirements: string;
  bookingFare: number;
  helperPayment: number;
}): { title: string; message: string } {
  const distLabel =
    params.distanceToPickupKm !== null && params.distanceToPickupKm >= 0
      ? `${params.distanceToPickupKm} km from pickup`
      : 'Distance unavailable';
  const stopText = params.stopsCount && params.stopsCount > 0 ? ` (${params.stopsCount} stop${params.stopsCount > 1 ? 's' : ''})` : '';
  return {
    title: `New Booking Request #${params.bookingId} (${params.bookingCode})`,
    message:
      `Booking ID: #${params.bookingId} (${params.bookingCode}) · Passenger: ${params.passengerName} · ` +
      `Pickup: ${params.pickupLocation}${stopText} (${distLabel}) · Destination: ${params.dropoffLocation} · ` +
      `Bags: ${params.numBags} ${params.luggageType || 'Medium'} · Assistance: ${params.assistanceRequirements} · ` +
      `Booking Fare: ₹${Number(params.bookingFare).toFixed(2)} (Helper Payout: ₹${Number(params.helperPayment).toFixed(2)}).`,
  };
}

function maskPhoneNumber(raw: unknown): string {
  const str = String(raw || '').trim();
  const digits = str.replace(/\D/g, '');
  if (digits.length < 4) return 'Hidden until accepted';
  return `******${digits.slice(-4)}`;
}

export function formatBookingForViewer(
  rawBooking: Record<string, any> | null,
  viewerRole: 'PASSENGER' | 'HELPER'
): Record<string, any> | null {
  if (!rawBooking) return null;
  const clone: Record<string, any> = {
    ...rawBooking,
    stops: Array.isArray(rawBooking.stops) ? [...rawBooking.stops] : [],
    assignment: rawBooking.assignment ? { ...rawBooking.assignment } : null,
    payment: rawBooking.payment ? { ...rawBooking.payment } : null,
    otp: rawBooking.otp ? { ...rawBooking.otp } : null,
    review: rawBooking.review ? { ...rawBooking.review } : null,
  };

  const assignmentStatus = clone.assignment?.status as string | undefined;
  const isAcceptedOrDone =
    assignmentStatus === 'ACCEPTED' ||
    assignmentStatus === 'COMPLETED' ||
    clone.status === 'Helper Accepted' ||
    clone.status === 'Helper On the Way' ||
    clone.status === 'Helper Arrived' ||
    clone.status === 'Assistance Started' ||
    clone.status === 'Assistance Completed';

  const canShareLiveHelperLocation =
    assignmentStatus === 'ACCEPTED' &&
    (clone.status === 'Helper Accepted' ||
      clone.status === 'Helper On the Way' ||
      clone.status === 'Helper Arrived' ||
      clone.status === 'Assistance Started');

  if (viewerRole === 'HELPER') {
    if (!isAcceptedOrDone) {
      clone.passenger_phone = maskPhoneNumber(clone.passenger_phone);
      clone.passenger_email = 'Hidden until booking accepted';
    }
    if (clone.otp) {
      clone.otp = {
        ...clone.otp,
        otp_code: clone.otp.is_verified ? clone.otp.otp_code : '******',
        qr_token: clone.otp.is_verified ? clone.otp.qr_token : '',
      };
    }
  } else if (viewerRole === 'PASSENGER') {
    if (clone.assignment && !isAcceptedOrDone) {
      clone.assignment.helper_phone = maskPhoneNumber(clone.assignment.helper_phone);
    }
  }

  if (clone.assignment && !canShareLiveHelperLocation) {
    clone.assignment.helper_lat = null;
    clone.assignment.helper_lng = null;
    clone.assignment.helper_has_live_gps = false;
  }

  return clone;
}

function broadcastBookingScoped(
  event: 'booking:created' | 'booking:updated',
  bookingId: number
) {
  const full = getFullBooking(bookingId) as Record<string, any> | null;
  if (!full) return;

  const passengerUserId = Number(full.passenger_user_id);
  const helperUserId = full.assignment?.helper_user_id
    ? Number(full.assignment.helper_user_id)
    : null;

  if (Number.isFinite(passengerUserId)) {
    broadcastEvent(event, formatBookingForViewer(full, 'PASSENGER'), [passengerUserId]);
  }
  if (helperUserId && Number.isFinite(helperUserId)) {
    broadcastEvent(event, formatBookingForViewer(full, 'HELPER'), [helperUserId]);
  }
}

function getFullBooking(bookingId: number) {
  const booking = db
    .prepare(
      `
      SELECT
        b.*,
        p.user_id as passenger_user_id,
        p.age as passenger_age,
        p.accessibility_requirements as passenger_accessibility
      FROM bookings b
      JOIN passengers p ON p.id = b.passenger_id
      WHERE b.id = ?
    `
    )
    .get(bookingId) as Record<string, unknown> | undefined;

  if (!booking) return null;

  const rawAssignment = db
    .prepare(
      `
      SELECT
        ha.*,
        u.full_name as helper_name,
        u.phone as helper_phone,
        u.id as helper_user_id,
        h.avatar_url as helper_avatar,
        CASE WHEN h.total_reviews > 0 THEN h.rating ELSE NULL END as helper_rating,
        h.total_reviews as helper_total_reviews,
        (SELECT COUNT(*) FROM reviews r WHERE r.helper_id = h.id AND r.rating >= 4) as helper_positive_reviews,
        h.completed_jobs as helper_completed_jobs,
        h.languages_known as helper_languages,
        h.assistance_categories as helper_categories,
        h.current_location as helper_location,
        COALESCE(h.gps_lat, h.lat) as helper_lat,
        COALESCE(h.gps_lng, h.lng) as helper_lng,
        CASE WHEN h.gps_lat IS NOT NULL AND h.gps_lng IS NOT NULL THEN 1 ELSE 0 END as helper_has_live_gps,
        h.is_available as helper_available,
        h.is_online as helper_online,
        h.experience_years as helper_experience
      FROM helper_assignments ha
      JOIN helpers h ON h.id = ha.helper_id
      JOIN users u ON u.id = h.user_id
      WHERE ha.booking_id = ? AND ha.status NOT IN ('REJECTED', 'TIMEOUT', 'EXPIRED', 'CANCELLED')
      ORDER BY ha.id DESC
      LIMIT 1
    `
    )
    .get(bookingId) as Record<string, any> | undefined;

  const assignment = rawAssignment
    ? {
        ...rawAssignment,
        distance_km:
          typeof rawAssignment.distance_km === 'number' && rawAssignment.distance_km >= 0
            ? rawAssignment.distance_km
            : null,
        eta_minutes:
          typeof rawAssignment.eta_minutes === 'number' && rawAssignment.eta_minutes >= 0
            ? rawAssignment.eta_minutes
            : null,
        helper_has_live_gps: Boolean(rawAssignment.helper_has_live_gps),
      }
    : null;

  const excludedRows = db
    .prepare(
      `SELECT DISTINCT helper_id FROM helper_assignments WHERE booking_id = ? AND status IN ('REJECTED', 'EXPIRED', 'TIMEOUT')`
    )
    .all(bookingId) as { helper_id: number }[];

  const payment = db.prepare('SELECT * FROM payments WHERE booking_id = ?').get(bookingId);
  const otp = db
    .prepare(
      'SELECT id, booking_id, otp_code, qr_token, is_verified, attempts, verified_at FROM otp_verification WHERE booking_id = ?'
    )
    .get(bookingId);
  const review = db.prepare('SELECT * FROM reviews WHERE booking_id = ?').get(bookingId);
  const stops = db
    .prepare('SELECT id, booking_id, stop_order, address, lat, lng, place_id FROM booking_stops WHERE booking_id = ? ORDER BY stop_order ASC, id ASC')
    .all(bookingId);

  return {
    ...booking,
    excluded_helper_ids: excludedRows.map((r) => r.helper_id),
    stops,
    assignment,
    payment: payment || null,
    otp: otp || null,
    review: review || null,
  };
}

function getUserProfile(userId: number) {
  const user = db
    .prepare(
      'SELECT id, full_name, email, phone, role, preferred_language, account_status, created_at FROM users WHERE id = ?'
    )
    .get(userId) as Record<string, unknown> | undefined;
  if (!user) return null;

  if (user.role === 'PASSENGER') {
    const passenger = db.prepare('SELECT * FROM passengers WHERE user_id = ?').get(userId);
    return { ...user, passenger };
  }
  if (user.role === 'HELPER') {
    const helper = db.prepare('SELECT * FROM helpers WHERE user_id = ?').get(userId);
    return { ...user, helper };
  }
  return user;
}

// ---------- AUTHENTICATION ----------

function normalizePhoneDigits(raw: string): string {
  return String(raw || '').replace(/\D/g, '');
}

const PHONE_NORMALIZE_SQL =
  "REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '+', ''), '(', ''), ')', '')";

function findUserByIdentifier(identifier: string) {
  const trimmed = String(identifier || '').trim();
  const normalizedEmail = trimmed.toLowerCase();
  const digits = normalizePhoneDigits(trimmed);
  const last10 = digits.length >= 10 ? digits.slice(-10) : '';

  if (trimmed.includes('@')) {
    return db
      .prepare('SELECT * FROM users WHERE LOWER(TRIM(email)) = ?')
      .get(normalizedEmail) as
      | { id: number; email: string; phone: string; password_hash: string; role: UserRole; reset_code?: string | null }
      | undefined;
  }

  if (last10) {
    return db
      .prepare(`SELECT * FROM users WHERE ${PHONE_NORMALIZE_SQL} LIKE ?`)
      .get(`%${last10}`) as
      | { id: number; email: string; phone: string; password_hash: string; role: UserRole; reset_code?: string | null }
      | undefined;
  }

  return db
    .prepare('SELECT * FROM users WHERE LOWER(TRIM(email)) = ?')
    .get(normalizedEmail) as
    | { id: number; email: string; phone: string; password_hash: string; role: UserRole; reset_code?: string | null }
    | undefined;
}

apiRouter.post('/auth/register/passenger', (req, res) => {
  const {
    fullName,
    email,
    phone,
    password,
    age,
    preferredLanguage = 'en',
    accessibilityRequirements = '',
    emergencyContact = '',
    autoLogin = false,
  } = req.body;

  if (
    typeof fullName !== 'string' ||
    typeof email !== 'string' ||
    typeof phone !== 'string' ||
    typeof password !== 'string'
  ) {
    res.status(400).json({ error: 'Name, email, mobile number, and password must be valid text values.' });
    return;
  }

  const trimmedName = fullName.trim();
  const normalizedEmail = email.trim().toLowerCase();
  const phoneDigits = normalizePhoneDigits(phone);

  if (trimmedName.length < 2) {
    res.status(400).json({ error: 'Please enter a valid full name.' });
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    res.status(400).json({ error: 'Please enter a valid email address.' });
    return;
  }
  if (phoneDigits.length < 10 || phoneDigits.length > 13) {
    res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
    return;
  }
  if (password.length < 6) {
    res.status(400).json({ error: 'Password must be at least 6 characters.' });
    return;
  }

  const last10 = phoneDigits.slice(-10);
  const existingEmail = db
    .prepare('SELECT id FROM users WHERE LOWER(TRIM(email)) = ?')
    .get(normalizedEmail);
  if (existingEmail) {
    res.status(409).json({ error: 'An account with this email already exists.' });
    return;
  }

  const existingPhone = db
    .prepare(`SELECT id FROM users WHERE ${PHONE_NORMALIZE_SQL} LIKE ?`)
    .get(`%${last10}`);
  if (existingPhone) {
    res.status(409).json({ error: 'An account with this mobile number already exists.' });
    return;
  }

  const safeLang = preferredLanguage === 'kn' || preferredLanguage === 'hi' ? preferredLanguage : 'en';

  const tx = db.transaction(() => {
    const uRes = db
      .prepare(
        `INSERT INTO users (full_name, email, phone, password_hash, role, preferred_language) VALUES (?, ?, ?, ?, 'PASSENGER', ?)`
      )
      .run(
        trimmedName,
        normalizedEmail,
        phone.trim(),
        hashPassword(password),
        safeLang
      );
    const userId = Number(uRes.lastInsertRowid);

    db.prepare(
      `INSERT INTO passengers (user_id, age, accessibility_requirements, emergency_contact) VALUES (?, ?, ?, ?)`
    ).run(userId, age ? Number(age) : null, String(accessibilityRequirements || ''), String(emergencyContact || ''));

    return userId;
  });

  const userId = tx();
  createNotification(
    userId,
    null,
    'WELCOME',
    'Welcome to PortoAssist',
    'Your passenger profile is ready. You can book luggage or mobility assistance anytime.'
  );

  const profile = getUserProfile(userId);
  if (autoLogin === true) {
    const { token } = createUserSession(userId, normalizedEmail, 'PASSENGER');
    setSessionCookie(req, res, token);
    res.status(201).json({
      token,
      user: getUserProfile(userId),
      message: 'Passenger registration successful! Please log in.',
    });
    return;
  }

  res.status(201).json({
    user: profile,
    message: 'Passenger registration successful! Please log in.',
  });
});

apiRouter.post('/auth/register/helper', (req, res) => {
  const {
    fullName,
    email,
    phone,
    password,
    languagesKnown = 'English, Hindi',
    experienceYears = 2,
    assistanceCategories = 'Luggage Porter, Wheelchair Support',
    currentLocation = 'KSR Bengaluru City Railway Station',
    lat = 12.9784,
    lng = 77.5715,
    maxBags = 6,
    maxWeightKg = 80,
    gpsLat,
    gpsLng,
    locationShared = false,
  } = req.body;

  if (
    typeof fullName !== 'string' ||
    typeof email !== 'string' ||
    typeof phone !== 'string' ||
    typeof password !== 'string'
  ) {
    res.status(400).json({ error: 'Name, email, mobile number, and password must be valid text values.' });
    return;
  }

  const trimmedName = fullName.trim();
  const normalizedEmail = email.trim().toLowerCase();
  const phoneDigits = normalizePhoneDigits(phone);

  if (trimmedName.length < 2) {
    res.status(400).json({ error: 'Please enter a valid full name.' });
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    res.status(400).json({ error: 'Please enter a valid email address.' });
    return;
  }
  if (phoneDigits.length < 10 || phoneDigits.length > 13) {
    res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
    return;
  }
  if (password.length < 6) {
    res.status(400).json({ error: 'Password must be at least 6 characters.' });
    return;
  }

  const last10 = phoneDigits.slice(-10);
  const existingEmail = db
    .prepare('SELECT id FROM users WHERE LOWER(TRIM(email)) = ?')
    .get(normalizedEmail);
  if (existingEmail) {
    res.status(409).json({ error: 'An account with this email already exists.' });
    return;
  }

  const existingPhone = db
    .prepare(`SELECT id FROM users WHERE ${PHONE_NORMALIZE_SQL} LIKE ?`)
    .get(`%${last10}`);
  if (existingPhone) {
    res.status(409).json({ error: 'An account with this mobile number already exists.' });
    return;
  }

  const hasValidSharedGps =
    locationShared === true &&
    typeof gpsLat === 'number' &&
    typeof gpsLng === 'number' &&
    Number.isFinite(gpsLat) &&
    Number.isFinite(gpsLng) &&
    Math.abs(gpsLat) <= 90 &&
    Math.abs(gpsLng) <= 180 &&
    !(Math.abs(gpsLat) < 0.0001 && Math.abs(gpsLng) < 0.0001);

  const tx = db.transaction(() => {
    const uRes = db
      .prepare(
        `INSERT INTO users (full_name, email, phone, password_hash, role, preferred_language) VALUES (?, ?, ?, ?, 'HELPER', 'en')`
      )
      .run(trimmedName, normalizedEmail, phone.trim(), hashPassword(password));
    const userId = Number(uRes.lastInsertRowid);

    db.prepare(
      `INSERT INTO helpers (
        user_id, avatar_url, languages_known, experience_years, assistance_categories,
        current_location, lat, lng, gps_lat, gps_lng, gps_updated_at, max_bags, max_weight_kg,
        is_available, is_online, current_booking_id, rating, total_reviews, completed_jobs, verified_status
      ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ${hasValidSharedGps ? "datetime('now')" : 'NULL'}, ?, ?, 0, 0, NULL, 0, 0, 0, 'ACTIVE')`
    ).run(
      userId,
      String(languagesKnown || 'English, Hindi'),
      Number(experienceYears) || 1,
      String(assistanceCategories || 'Luggage Porter, Wheelchair Support'),
      String(currentLocation || 'KSR Bengaluru City Railway Station'),
      hasValidSharedGps ? gpsLat : Number(lat) || 12.9784,
      hasValidSharedGps ? gpsLng : Number(lng) || 77.5715,
      hasValidSharedGps ? gpsLat : null,
      hasValidSharedGps ? gpsLng : null,
      Number(maxBags) || 6,
      Number(maxWeightKg) || 80
    );

    return userId;
  });

  const userId = tx();
  createNotification(
    userId,
    null,
    'WELCOME',
    'Helper Account Active',
    'Your helper account is registered. Log in and set your status to Available when ready to accept requests.'
  );

  res.status(201).json({
    user: getUserProfile(userId),
    message: 'Helper registration successful! Please log in.',
  });
});

apiRouter.post('/auth/login', (req, res) => {
  const { identifier, email, password, expectedRole } = req.body as {
    identifier?: string;
    email?: string;
    password?: string;
    expectedRole?: UserRole;
  };

  const rawId = typeof identifier === 'string' && identifier.trim() ? identifier : email;
  const loginId = typeof rawId === 'string' ? rawId.trim() : '';

  if (!loginId || typeof password !== 'string' || password.length === 0) {
    res.status(400).json({ error: 'Email or mobile number and password are required.' });
    return;
  }

  if (expectedRole !== undefined && expectedRole !== 'PASSENGER' && expectedRole !== 'HELPER') {
    res.status(400).json({ error: 'Invalid login role selected.' });
    return;
  }

  const user = findUserByIdentifier(loginId);

  if (!user || !verifyPassword(password, user.password_hash)) {
    res.status(401).json({ error: 'Invalid login credentials. Please check your details and try again.' });
    return;
  }

  if (expectedRole && user.role !== expectedRole) {
    res.status(403).json({
      error: `This account is registered as ${user.role}, not ${expectedRole}. Please switch to ${user.role === 'HELPER' ? 'Helper' : 'Passenger'} Login.`,
    });
    return;
  }

  const profile = getUserProfile(user.id) as Record<string, any>;
  if (
    !profile ||
    profile?.account_status === 'BLOCKED' ||
    (user.role === 'HELPER' && profile?.helper?.verified_status === 'BLOCKED')
  ) {
    res.status(403).json({ error: 'This account has been blocked due to automated safety reports.' });
    return;
  }

  const { token } = createUserSession(user.id, user.email, user.role);
  const refreshedProfile = getUserProfile(user.id);
  setSessionCookie(req, res, token);

  if (user.role === 'HELPER') {
    broadcastEvent('helpers:updated', { reason: 'login', helperUserId: user.id });
  }

  res.json({
    token,
    user: refreshedProfile,
  });
});

apiRouter.post('/auth/logout', (req, res) => {
  const { token } = extractTokenFromRequest(req);
  const revoked = revokeSessionByToken(token || null);
  clearSessionCookie(req, res);
  if (revoked?.role === 'HELPER') {
    broadcastEvent('helpers:updated', { reason: 'logout', helperUserId: revoked.userId });
  }
  res.json({ ok: true, message: 'Logged out successfully.' });
});

apiRouter.post('/auth/forgot-password', (req, res) => {
  const { identifier, email } = req.body as { identifier?: string; email?: string };
  const lookup = (identifier || email || '').trim();
  if (!lookup) {
    res.status(400).json({ error: 'Registered email address or mobile number is required.' });
    return;
  }
  const user = findUserByIdentifier(lookup);
  if (!user) {
    res.status(404).json({ error: 'No account found with that email address or mobile number.' });
    return;
  }
  const resetCode = String(crypto.randomInt(100000, 999999));
  db.prepare('UPDATE users SET reset_code = ? WHERE id = ?').run(resetCode, user.id);
  res.json({
    message: 'A 6-digit OTP verification code has been generated for password reset.',
    email: user.email,
    demoResetCode: resetCode,
  });
});

apiRouter.post('/auth/reset-password', (req, res) => {
  const { identifier, email, resetCode, newPassword } = req.body as {
    identifier?: string;
    email?: string;
    resetCode?: string;
    newPassword?: string;
  };
  const lookup = (identifier || email || '').trim();
  if (!lookup || !resetCode || typeof newPassword !== 'string' || newPassword.length < 6) {
    res.status(400).json({ error: 'Valid account, 6-digit OTP code, and new password (min 6 chars) are required.' });
    return;
  }
  const user = findUserByIdentifier(lookup);

  if (!user || !user.reset_code || user.reset_code !== String(resetCode).trim()) {
    res.status(400).json({ error: 'Invalid or expired OTP verification code.' });
    return;
  }

  db.prepare('UPDATE users SET password_hash = ?, reset_code = NULL WHERE id = ?').run(
    hashPassword(newPassword),
    user.id
  );
  res.json({ message: 'Password updated successfully. You can now sign in.' });
});

// Hands-free OTP sign-in for visually impaired passengers (no password spoken)
apiRouter.post('/auth/voice-otp/request', (req, res) => {
  const { identifier, email } = req.body as { identifier?: string; email?: string };
  const lookup = (identifier || email || '').trim();
  if (!lookup) {
    res.status(400).json({ error: 'Registered email address or mobile number is required.' });
    return;
  }
  const user = findUserByIdentifier(lookup);
  if (!user) {
    res.status(404).json({ error: 'No passenger account found with that email or mobile number.' });
    return;
  }
  if (user.role !== 'PASSENGER') {
    res.status(403).json({ error: 'Voice OTP login is restricted to passenger accounts.' });
    return;
  }
  const profile = getUserProfile(user.id) as Record<string, any> | null;
  if (profile?.account_status === 'BLOCKED') {
    res.status(403).json({ error: 'This account has been blocked due to automated safety reports.' });
    return;
  }

  const otpCode = String(crypto.randomInt(100000, 999999));
  const expiresAt = Date.now() + 10 * 60 * 1000;
  db.prepare('UPDATE users SET reset_code = ? WHERE id = ?').run(`V:${otpCode}:${expiresAt}`, user.id);

  res.json({
    message: 'A 6-digit voice login OTP has been generated.',
    email: user.email,
    demoOtpCode: otpCode,
  });
});

apiRouter.post('/auth/voice-otp/verify', (req, res) => {
  const { identifier, email, otpCode } = req.body as {
    identifier?: string;
    email?: string;
    otpCode?: string;
  };
  const lookup = (identifier || email || '').trim();
  const cleanOtp = String(otpCode || '').replace(/\D/g, '');
  if (!lookup || cleanOtp.length !== 6) {
    res.status(400).json({ error: 'Registered account and 6-digit OTP code are required.' });
    return;
  }

  const user = findUserByIdentifier(lookup);
  if (!user || user.role !== 'PASSENGER' || !user.reset_code || !user.reset_code.startsWith('V:')) {
    res.status(401).json({ error: 'Invalid or expired voice login OTP.' });
    return;
  }

  const [, expectedOtp, expStr] = user.reset_code.split(':');
  const expMs = Number(expStr || 0);
  if (expectedOtp !== cleanOtp || (expMs > 0 && Date.now() > expMs)) {
    res.status(401).json({ error: 'Incorrect or expired OTP code. Please try again.' });
    return;
  }

  const profile = getUserProfile(user.id) as Record<string, any> | null;
  if (!profile || profile.account_status === 'BLOCKED') {
    res.status(403).json({ error: 'This account has been blocked due to automated safety reports.' });
    return;
  }

  db.prepare('UPDATE users SET reset_code = NULL WHERE id = ?').run(user.id);
  const { token } = createUserSession(user.id, user.email, user.role);
  setSessionCookie(req, res, token);
  res.json({ token, user: getUserProfile(user.id) });
});

apiRouter.get('/auth/me', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const profile = getUserProfile(req.auth!.userId) as Record<string, any> | null;
  if (!profile) {
    clearSessionCookie(req, res);
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  const token = signToken({
    userId: req.auth!.userId,
    email: String(profile.email || req.auth!.email),
    role: req.auth!.role,
    sid: req.auth!.sid,
  });
  res.json({ user: profile, token });
});

apiRouter.patch('/profile', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const {
    fullName,
    phone,
    preferredLanguage,
    age,
    accessibilityRequirements,
    emergencyContact,
    languagesKnown,
    experienceYears,
    assistanceCategories,
    currentLocation,
    avatarUrl,
    gpsLat,
    gpsLng,
    locationShared,
  } = req.body;
  const userId = req.auth!.userId;

  let sanitizedAvatar: string | null | undefined = undefined;
  if (avatarUrl === null || avatarUrl === '') {
    sanitizedAvatar = null;
  } else if (typeof avatarUrl === 'string') {
    const trimmedAvatar = avatarUrl.trim();
    if (!/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmedAvatar)) {
      res.status(400).json({ error: 'Profile picture must be a valid PNG, JPEG, or WebP image.' });
      return;
    }
    if (trimmedAvatar.length > 700_000) {
      res.status(400).json({ error: 'Profile picture must be smaller than 500 KB.' });
      return;
    }
    sanitizedAvatar = trimmedAvatar;
  }

  db.prepare(
    `UPDATE users SET
      full_name = COALESCE(?, full_name),
      phone = COALESCE(?, phone),
      preferred_language = COALESCE(?, preferred_language)
     WHERE id = ?`
  ).run(fullName || null, phone || null, preferredLanguage || null, userId);

  if (req.auth!.role === 'PASSENGER') {
    db.prepare(
      `UPDATE passengers SET
        age = COALESCE(?, age),
        accessibility_requirements = COALESCE(?, accessibility_requirements),
        emergency_contact = COALESCE(?, emergency_contact)
       WHERE user_id = ?`
    ).run(age !== undefined ? Number(age) : null, accessibilityRequirements ?? null, emergencyContact ?? null, userId);
  }

  if (req.auth!.role === 'HELPER') {
    db.prepare(
      `UPDATE helpers SET
        languages_known = COALESCE(?, languages_known),
        experience_years = COALESCE(?, experience_years),
        assistance_categories = COALESCE(?, assistance_categories),
        current_location = COALESCE(?, current_location)
       WHERE user_id = ?`
    ).run(languagesKnown ?? null, experienceYears ? Number(experienceYears) : null, assistanceCategories ?? null, currentLocation ?? null, userId);

    if (
      locationShared === true &&
      typeof gpsLat === 'number' &&
      typeof gpsLng === 'number' &&
      Number.isFinite(gpsLat) &&
      Number.isFinite(gpsLng) &&
      Math.abs(gpsLat) <= 90 &&
      Math.abs(gpsLng) <= 180 &&
      !(Math.abs(gpsLat) < 0.0001 && Math.abs(gpsLng) < 0.0001)
    ) {
      db.prepare(
        `UPDATE helpers SET gps_lat = ?, gps_lng = ?, gps_updated_at = datetime('now'), lat = ?, lng = ? WHERE user_id = ?`
      ).run(gpsLat, gpsLng, gpsLat, gpsLng, userId);
    }

    if (sanitizedAvatar !== undefined) {
      db.prepare(`UPDATE helpers SET avatar_url = ? WHERE user_id = ?`).run(sanitizedAvatar, userId);
    }
    broadcastEvent('helpers:updated', { reason: 'profile_updated', helperUserId: userId });
  }

  res.json({ user: getUserProfile(userId) });
});

// ---------- FARE ESTIMATION & HELPER MATCHING ----------

apiRouter.get('/pricing/config', (_req, res) => {
  res.json({ config: getPricingConfig() });
});

apiRouter.post('/fare/estimate', async (req, res) => {
  const {
    travelType = 'Railway Station',
    pickupLat,
    pickupLng,
    dropoffLat,
    dropoffLng,
    stops = [],
    stopsCount,
    distanceKm,
    numBags = 2,
    luggageType = 'Medium',
    luggageWeightKg = 20,
    waitingMinutes = 0,
    estimatedDurationMin = 30,
    mobilityAssistance = false,
    wheelchairAssistance = false,
    verifyRoute = false,
  } = req.body;

  const validStops = Array.isArray(stops)
    ? stops
        .filter((s: any) => s && Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)))
        .slice(0, 5)
        .map((s: any) => ({ lat: Number(s.lat), lng: Number(s.lng) }))
    : [];

  const resolvedStopsCount =
    typeof stopsCount === 'number' && Number.isFinite(stopsCount) && stopsCount >= 0
      ? Math.floor(stopsCount)
      : Array.isArray(stops)
      ? stops.filter(Boolean).length
      : 0;

  let computedDistance =
    typeof distanceKm === 'number' && Number.isFinite(distanceKm) && distanceKm >= 0
      ? distanceKm
      : 0;
  let resolvedDuration = Number(estimatedDurationMin) || 30;

  const hasCoords =
    typeof pickupLat === 'number' &&
    Number.isFinite(pickupLat) &&
    typeof pickupLng === 'number' &&
    Number.isFinite(pickupLng) &&
    typeof dropoffLat === 'number' &&
    Number.isFinite(dropoffLat) &&
    typeof dropoffLng === 'number' &&
    Number.isFinite(dropoffLng);

  if (hasCoords && (verifyRoute || typeof distanceKm !== 'number')) {
    const samePoint =
      Math.abs(pickupLat - dropoffLat) < 0.0001 &&
      Math.abs(pickupLng - dropoffLng) < 0.0001 &&
      validStops.length === 0;
    if (samePoint) {
      computedDistance = 0;
    } else {
      const routeMetrics = await computeBookingRouteMetrics(
        pickupLat,
        pickupLng,
        dropoffLat,
        dropoffLng,
        validStops
      );
      computedDistance = routeMetrics.distanceKm;
      resolvedDuration = routeMetrics.durationMin;
    }
  }

  const breakdown = calculateFare({
    travelType: travelType as TravelType,
    distanceKm: computedDistance,
    numBags: Number(numBags),
    luggageType: normalizeLuggageType(luggageType),
    luggageWeightKg: Number(luggageWeightKg),
    stopsCount: resolvedStopsCount,
    waitingMinutes: Number(waitingMinutes),
    estimatedDurationMin: resolvedDuration,
    mobilityAssistance: Boolean(mobilityAssistance),
    wheelchairAssistance: Boolean(wheelchairAssistance),
  });

  res.json(breakdown);
});

apiRouter.post('/helpers/match', async (req, res) => {
  const {
    pickupLat = 12.9781,
    pickupLng = 77.5702,
    numBags = 2,
    luggageWeightKg = 20,
    mobilityAssistance = false,
    wheelchairAssistance = false,
    preferredLanguage = 'en',
    travelDate,
    travelTime,
    estimatedDurationMin,
    excludeHelperIds,
  } = req.body;

  const { token: authToken } = extractTokenFromRequest(req);
  const authPayload = authToken ? verifyToken(authToken) : null;

  const { helpers: candidates, diagnostics } = await findMatchingHelpersWithDiagnostics({
    pickupLat: Number(pickupLat),
    pickupLng: Number(pickupLng),
    numBags: Number(numBags),
    luggageWeightKg: Number(luggageWeightKg),
    mobilityAssistance: Boolean(mobilityAssistance),
    wheelchairAssistance: Boolean(wheelchairAssistance),
    preferredLanguage: String(preferredLanguage),
    travelDate: typeof travelDate === 'string' ? travelDate : undefined,
    travelTime: typeof travelTime === 'string' ? travelTime : undefined,
    estimatedDurationMin: estimatedDurationMin ? Number(estimatedDurationMin) : undefined,
    excludeHelperIds: Array.isArray(excludeHelperIds) ? excludeHelperIds.map(Number).filter(Number.isFinite) : undefined,
    passengerUserId: authPayload?.userId,
  });

  res.json({ helpers: candidates, diagnostics });
});

// ---------- GOOGLE MAPS CONFIG & GEOCODING PROXY ----------

apiRouter.get('/maps/config', (_req, res) => {
  const apiKey = getMapsApiKey();
  res.json({
    configured: Boolean(apiKey && !apiKey.startsWith('MY_')),
    apiKey: apiKey && !apiKey.startsWith('MY_') ? apiKey : '',
  });
});

// In-memory short-TTL caches for fast Maps, Places & Route lookups
const MAPS_CACHE_TTL_MS = 10 * 60 * 1000;
const reverseGeocodeCache = new Map<
  string,
  { expiresAt: number; data: { formattedAddress: string; placeId: string; lat: number; lng: number } }
>();
const geocodeCache = new Map<
  string,
  { expiresAt: number; data: { formattedAddress: string; placeId: string; lat: number; lng: number } }
>();
const placesSearchCache = new Map<string, { expiresAt: number; candidates: any[] }>();
const routeComputeCache = new Map<
  string,
  { expiresAt: number; distanceKm: number; durationMin: number; source: string }
>();

apiRouter.post('/maps/reverse-geocode', async (req, res) => {
  const { lat, lng, languageCode = 'en' } = req.body as {
    lat?: number;
    lng?: number;
    languageCode?: string;
  };
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    res.status(400).json({ error: 'Valid numeric latitude and longitude are required.' });
    return;
  }

  const revCacheKey = `${lat.toFixed(4)},${lng.toFixed(4)}|${languageCode}`;
  const cachedRev = reverseGeocodeCache.get(revCacheKey);
  if (cachedRev && Date.now() < cachedRev.expiresAt) {
    res.json({ ...cachedRev.data, cached: true });
    return;
  }

  const apiKey = getMapsApiKey();
  if (!apiKey || apiKey.startsWith('MY_')) {
    res.status(503).json({ error: 'GOOGLE_MAPS_NOT_CONFIGURED' });
    return;
  }

  try {
    const v4Url = new URL('https://geocode.googleapis.com/v4/geocode/location');
    v4Url.searchParams.set('location.latitude', String(lat));
    v4Url.searchParams.set('location.longitude', String(lng));
    v4Url.searchParams.set('languageCode', String(languageCode));

    const v4Res = await fetch(v4Url.toString(), {
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'results.placeId,results.formattedAddress,results.location',
        'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
      },
    });

    if (v4Res.status === 429) {
      res.status(429).json({ error: 'RESOURCE_EXHAUSTED', quotaExceeded: true });
      return;
    }

    if (v4Res.ok) {
      const v4Data = (await v4Res.json()) as {
        results?: Array<{ placeId?: string; formattedAddress?: string; location?: { latitude?: number; longitude?: number } }>;
      };
      const first = v4Data.results?.[0];
      if (first?.formattedAddress) {
        const result = {
          formattedAddress: first.formattedAddress,
          placeId: first.placeId || '',
          lat: first.location?.latitude ?? lat,
          lng: first.location?.longitude ?? lng,
        };
        reverseGeocodeCache.set(revCacheKey, { expiresAt: Date.now() + MAPS_CACHE_TTL_MS, data: result });
        res.json(result);
        return;
      }
    }

    // Standard Geocoding REST fallback
    const legacyUrl = `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&language=${encodeURIComponent(
      languageCode
    )}&key=${encodeURIComponent(apiKey)}`;
    const legacyRes = await fetch(legacyUrl);
    if (legacyRes.status === 429) {
      res.status(429).json({ error: 'RESOURCE_EXHAUSTED', quotaExceeded: true });
      return;
    }
    const legacyData = (await legacyRes.json()) as {
      status?: string;
      results?: Array<{ place_id?: string; formatted_address?: string; geometry?: { location?: { lat: number; lng: number } } }>;
    };

    if (legacyData.status === 'OVER_QUERY_LIMIT') {
      res.status(429).json({ error: 'RESOURCE_EXHAUSTED', quotaExceeded: true });
      return;
    }

    const hit = legacyData.results?.[0];
    if (!hit?.formatted_address) {
      res.status(404).json({ error: 'No address found for these coordinates.' });
      return;
    }

    const result = {
      formattedAddress: hit.formatted_address,
      placeId: hit.place_id || '',
      lat: hit.geometry?.location?.lat ?? lat,
      lng: hit.geometry?.location?.lng ?? lng,
    };
    reverseGeocodeCache.set(revCacheKey, { expiresAt: Date.now() + MAPS_CACHE_TTL_MS, data: result });
    res.json(result);
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Reverse geocoding request failed.' });
  }
});

apiRouter.post('/maps/geocode', async (req, res) => {
  const { address, languageCode = 'en' } = req.body as {
    address?: string;
    languageCode?: string;
  };
  if (!address || !address.trim()) {
    res.status(400).json({ error: 'Address query is required.' });
    return;
  }

  const geoCacheKey = `${address.trim().toLowerCase()}|${languageCode}`;
  const cachedGeo = geocodeCache.get(geoCacheKey);
  if (cachedGeo && Date.now() < cachedGeo.expiresAt) {
    res.json({ ...cachedGeo.data, cached: true });
    return;
  }

  const apiKey = getMapsApiKey();
  if (!apiKey || apiKey.startsWith('MY_')) {
    res.status(503).json({ error: 'GOOGLE_MAPS_NOT_CONFIGURED' });
    return;
  }

  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
      address.trim()
    )}&language=${encodeURIComponent(languageCode)}&key=${encodeURIComponent(apiKey)}`;
    const gRes = await fetch(url);
    if (gRes.status === 429) {
      res.status(429).json({ error: 'RESOURCE_EXHAUSTED', quotaExceeded: true });
      return;
    }
    const data = (await gRes.json()) as {
      status?: string;
      results?: Array<{ place_id?: string; formatted_address?: string; geometry?: { location?: { lat: number; lng: number } } }>;
    };
    if (data.status === 'OVER_QUERY_LIMIT') {
      res.status(429).json({ error: 'RESOURCE_EXHAUSTED', quotaExceeded: true });
      return;
    }
    const hit = data.results?.[0];
    if (!hit?.geometry?.location) {
      res.status(404).json({ error: 'Location not found. Please refine your search.' });
      return;
    }
    const result = {
      formattedAddress: hit.formatted_address || address.trim(),
      placeId: hit.place_id || '',
      lat: hit.geometry.location.lat,
      lng: hit.geometry.location.lng,
    };
    geocodeCache.set(geoCacheKey, { expiresAt: Date.now() + MAPS_CACHE_TTL_MS, data: result });
    res.json(result);
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Geocoding request failed.' });
  }
});

// Places API (New) text search proxy for conversational destination & pickup disambiguation
apiRouter.post('/maps/places-search', async (req, res) => {
  const { query, languageCode = 'en', biasLat, biasLng } = req.body as {
    query?: string;
    languageCode?: string;
    biasLat?: number;
    biasLng?: number;
  };
  if (!query || !query.trim()) {
    res.status(400).json({ error: 'Search query is required.' });
    return;
  }

  const apiKey = getMapsApiKey();
  if (!apiKey || apiKey.startsWith('MY_')) {
    res.status(503).json({ error: 'GOOGLE_MAPS_NOT_CONFIGURED' });
    return;
  }

  const biasKey =
    typeof biasLat === 'number' && typeof biasLng === 'number'
      ? `${biasLat.toFixed(2)},${biasLng.toFixed(2)}`
      : 'none';
  const cacheKey = `${query.trim().toLowerCase()}|${languageCode}|${biasKey}`;
  const cached = placesSearchCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    res.json({ candidates: cached.candidates, cached: true });
    return;
  }

  try {
    const payload: Record<string, unknown> = {
      textQuery: query.trim(),
      languageCode,
      maxResultCount: 5,
    };
    if (
      typeof biasLat === 'number' &&
      typeof biasLng === 'number' &&
      Number.isFinite(biasLat) &&
      Number.isFinite(biasLng)
    ) {
      payload.locationBias = {
        circle: {
          center: { latitude: biasLat, longitude: biasLng },
          radius: 50000.0,
        },
      };
    }

    const placesRes = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      signal: AbortSignal.timeout(4000),
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask':
          'places.id,places.displayName,places.formattedAddress,places.location,places.types',
        'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
      },
      body: JSON.stringify(payload),
    });

    if (placesRes.status === 429) {
      res.status(429).json({ error: 'RESOURCE_EXHAUSTED', quotaExceeded: true });
      return;
    }

    if (placesRes.ok) {
      const data = (await placesRes.json()) as {
        places?: Array<{
          id?: string;
          displayName?: { text?: string };
          formattedAddress?: string;
          location?: { latitude?: number; longitude?: number };
          types?: string[];
        }>;
      };
      const candidates = (data.places || [])
        .filter((p) => p.location && typeof p.location.latitude === 'number')
        .map((p) => ({
          placeId: p.id || '',
          displayName: p.displayName?.text || p.formattedAddress || query.trim(),
          formattedAddress: p.formattedAddress || p.displayName?.text || query.trim(),
          lat: Number(p.location!.latitude!.toFixed(6)),
          lng: Number(p.location!.longitude!.toFixed(6)),
          types: p.types || [],
        }));

      if (candidates.length > 0) {
        if (placesSearchCache.size >= 300) {
          const oldest = placesSearchCache.keys().next().value;
          if (oldest) placesSearchCache.delete(oldest);
        }
        placesSearchCache.set(cacheKey, { expiresAt: Date.now() + MAPS_CACHE_TTL_MS, candidates });
        res.json({ candidates });
        return;
      }
    }

    // Geocoding REST fallback if Places (New) returns empty or is restricted
    const geoUrl = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
      query.trim()
    )}&language=${encodeURIComponent(languageCode)}&key=${encodeURIComponent(apiKey)}`;
    const geoRes = await fetch(geoUrl, { signal: AbortSignal.timeout(4000) });
    if (geoRes.status === 429) {
      res.status(429).json({ error: 'RESOURCE_EXHAUSTED', quotaExceeded: true });
      return;
    }
    const geoData = (await geoRes.json()) as {
      status?: string;
      results?: Array<{
        place_id?: string;
        formatted_address?: string;
        types?: string[];
        geometry?: { location?: { lat: number; lng: number } };
      }>;
    };
    if (geoData.status === 'OVER_QUERY_LIMIT') {
      res.status(429).json({ error: 'RESOURCE_EXHAUSTED', quotaExceeded: true });
      return;
    }
    const candidates = (geoData.results || [])
      .slice(0, 5)
      .filter((r) => r.geometry?.location)
      .map((r) => ({
        placeId: r.place_id || '',
        displayName: (r.formatted_address || '').split(',')[0] || query.trim(),
        formattedAddress: r.formatted_address || query.trim(),
        lat: Number(r.geometry!.location!.lat.toFixed(6)),
        lng: Number(r.geometry!.location!.lng.toFixed(6)),
        types: r.types || [],
      }));

    if (candidates.length === 0) {
      res.status(404).json({ error: 'No matching places found for your query.' });
      return;
    }
    placesSearchCache.set(cacheKey, { expiresAt: Date.now() + MAPS_CACHE_TTL_MS, candidates });
    res.json({ candidates });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Places search request failed.' });
  }
});

// Routes API proxy for distance & travel duration in voice booking / multi-stop route checks
apiRouter.post('/maps/compute-route', async (req, res) => {
  const { originLat, originLng, destLat, destLng, stops } = req.body as {
    originLat?: number;
    originLng?: number;
    destLat?: number;
    destLng?: number;
    stops?: Array<{ lat?: number; lng?: number }>;
  };
  if (
    !isValidLatLng(originLat, originLng) ||
    !isValidLatLng(destLat, destLng)
  ) {
    res.status(400).json({ error: 'Valid origin and destination coordinates are required.' });
    return;
  }

  const validStops = Array.isArray(stops)
    ? stops
        .filter((s) => isValidLatLng(s?.lat, s?.lng))
        .slice(0, 5)
        .map((s) => ({ lat: Number(s.lat), lng: Number(s.lng) }))
    : [];

  const metrics = await computeBookingRouteMetrics(originLat!, originLng!, destLat!, destLng!, validStops);
  if (metrics.quotaExceeded) {
    res.status(429).json({ error: 'RESOURCE_EXHAUSTED', quotaExceeded: true });
    return;
  }
  res.json({
    distanceKm: metrics.distanceKm,
    durationMin: metrics.durationMin,
    source: metrics.source,
  });
});

// Only return genuinely registered, active, logged-in, heartbeat-fresh, available, and non-busy helpers
apiRouter.get('/helpers/public', async (_req, res) => {
  const helpers = await getEligibleAvailableHelpers();
  res.json({ helpers });
});

// Passenger Portal "Available Helpers Near You" directory endpoint:
// Returns ALL genuine registered helpers (Available, Busy, Offline) with real rating/reviews & masked GPS.
apiRouter.get('/helpers/available', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const rawLat = req.query.lat !== undefined ? Number(req.query.lat) : null;
  const rawLng = req.query.lng !== undefined ? Number(req.query.lng) : null;
  const passengerLat = rawLat !== null && Number.isFinite(rawLat) ? rawLat : null;
  const passengerLng = rawLng !== null && Number.isFinite(rawLng) ? rawLng : null;

  const helpers = await getAllRegisteredHelpersDirectory({
    passengerLat,
    passengerLng,
    passengerUserId: req.auth!.userId,
  });
  res.json({ helpers });
});

// Shared automatic reassignment or searching fallback for all bookings
async function autoReassignOrSearchBooking(
  bookingId: number,
  reason: 'REJECTED' | 'TIMEOUT' | 'EXPIRED' = 'REJECTED',
  oldHelperUserId?: number | null
) {
  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking || booking.status === 'Booking Cancelled' || booking.status === 'Assistance Completed') {
    return { booking, reassigned: false };
  }

  const excludedIds = (
    db
      .prepare(`SELECT DISTINCT helper_id FROM helper_assignments WHERE booking_id = ? AND status IN ('REJECTED', 'TIMEOUT', 'EXPIRED')`)
      .all(bookingId) as { helper_id: number }[]
  ).map((r) => r.helper_id);

  const nextCandidates = await findMatchingHelpers({
    pickupLat: booking.pickup_lat,
    pickupLng: booking.pickup_lng,
    numBags: booking.num_bags,
    luggageWeightKg: booking.luggage_weight_kg,
    mobilityAssistance: Boolean(booking.mobility_assistance),
    wheelchairAssistance: Boolean(booking.wheelchair_assistance),
    preferredLanguage: booking.preferred_language,
    travelDate: booking.travel_date,
    travelTime: booking.travel_time,
    estimatedDurationMin: booking.estimated_duration_min,
    excludeHelperIds: excludedIds,
    passengerUserId: booking.passenger_user_id,
  });

  const expSec = getPricingConfig().requestExpirationSeconds;

  const pickedNext = db.transaction(() => {
    let chosen: (typeof nextCandidates)[number] | null = null;
    for (const cand of nextCandidates) {
      if (
        !isHelperBusyOrConflicting(
          cand.helperId,
          booking.travel_date,
          booking.travel_time,
          booking.estimated_duration_min
        )
      ) {
        chosen = cand;
        break;
      }
    }

    if (chosen) {
      db.prepare(
        `UPDATE helper_assignments SET status = 'CANCELLED', responded_at = datetime('now') WHERE booking_id = ? AND status = 'PENDING'`
      ).run(booking.id);
      db.prepare(
        `INSERT INTO helper_assignments (booking_id, helper_id, assignment_type, match_score, eta_minutes, distance_km, status, expires_at)
         VALUES (?, ?, 'AUTO', ?, ?, ?, 'PENDING', datetime('now', '+' || ? || ' seconds'))`
      ).run(
        booking.id,
        chosen.helperId,
        chosen.matchScore,
        chosen.etaMinutes ?? -1,
        chosen.distanceKm ?? -1,
        expSec
      );
      db.prepare(
        `UPDATE bookings SET status = 'Helper Assigned', assigned_helper_id = ?, last_assignment_outcome = 'NONE', updated_at = datetime('now') WHERE id = ?`
      ).run(chosen.helperId, booking.id);
      return chosen;
    }

    db.prepare(
      `UPDATE bookings SET status = 'Searching for Helper', assigned_helper_id = NULL, last_assignment_outcome = ?, updated_at = datetime('now') WHERE id = ?`
    ).run(reason === 'REJECTED' ? 'REJECTED' : 'EXPIRED', booking.id);
    return null;
  })();

  if (pickedNext) {
    const ratingLabel = pickedNext.rating !== null ? ` (${pickedNext.rating}★)` : '';
    createNotification(
      booking.passenger_user_id,
      booking.id,
      'HELPER_REASSIGNED',
      `Smart Helper Assigned: ${pickedNext.fullName}`,
      `${reason === 'REJECTED' ? 'Previous helper declined. ' : 'Previous request expired. '}Automatically matched ${pickedNext.fullName}${ratingLabel} to ${booking.booking_code}. Waiting for confirmation.`
    );
    const reqLabel =
      booking.assistance_category ||
      (booking.wheelchair_assistance
        ? 'Wheelchair Assistance'
        : booking.mobility_assistance
        ? 'Mobility Escort Assistance'
        : 'Luggage Assistance');
    const helperAlert = buildHelperAssignmentNotificationDetails({
      bookingId: booking.id,
      bookingCode: booking.booking_code,
      passengerName: booking.passenger_name,
      pickupLocation: booking.pickup_location,
      dropoffLocation: booking.dropoff_location,
      stopsCount: Number(booking.stops_count || 0),
      distanceToPickupKm: pickedNext.distanceKm,
      numBags: Number(booking.num_bags || 1),
      luggageType: booking.luggage_type || 'Medium',
      assistanceRequirements: booking.special_requirements
        ? `${reqLabel} (${booking.special_requirements})`
        : reqLabel,
      bookingFare: Number(booking.estimated_fare),
      helperPayment: Number(booking.helper_payment),
    });
    createNotification(
      pickedNext.userId,
      booking.id,
      'NEW_ASSIGNMENT',
      helperAlert.title,
      helperAlert.message
    );
  } else {
    createNotification(
      booking.passenger_user_id,
      booking.id,
      'SEARCHING_HELPER',
      `No Helpers Nearby: ${booking.booking_code}`,
      'Sorry, no available helpers were found near your pickup location. Please try again later.'
    );
  }

  if (oldHelperUserId && reason === 'EXPIRED') {
    createNotification(
      oldHelperUserId,
      booking.id,
      'REQUEST_EXPIRED',
      `Request Expired: ${booking.booking_code}`,
      `Request ${booking.booking_code} expired before acceptance and was reassigned.`
    );
  }

  broadcastBookingScoped('booking:updated', bookingId);
  if (oldHelperUserId && (!pickedNext || oldHelperUserId !== pickedNext.userId)) {
    const oldHelperView = formatBookingForViewer(getFullBooking(bookingId), 'HELPER');
    broadcastEvent('booking:updated', oldHelperView, [oldHelperUserId]);
  }
  broadcastEvent('helpers:updated', { reason: 'assignment_updated', bookingId });
  const updated = formatBookingForViewer(getFullBooking(bookingId), 'PASSENGER');
  return { booking: updated, reassigned: Boolean(pickedNext) };
}

// Background presence & expiration sweeper: marks expired helper heartbeats offline and auto-reassigns timed-out PENDING offers
const autoDispatchInterval = setInterval(() => {
  void (async () => {
    try {
      const offlined = sweepOfflineHelpers();
      if (offlined > 0) {
        broadcastEvent('helpers:updated', { reason: 'heartbeat_timeout' });
      }

      const expSec = getPricingConfig().requestExpirationSeconds;
      const stale = db
        .prepare(
          `SELECT ha.id as assignment_id, ha.booking_id, h.user_id as helper_user_id
           FROM helper_assignments ha
           JOIN bookings b ON b.id = ha.booking_id
           JOIN helpers h ON h.id = ha.helper_id
           WHERE ha.status = 'PENDING'
             AND b.status IN ('Helper Assigned', 'Booking Requested')
             AND (
               (ha.expires_at IS NOT NULL AND ha.expires_at <= datetime('now'))
               OR (ha.expires_at IS NULL AND ha.assigned_at <= datetime('now', '-' || ? || ' seconds'))
             )`
        )
        .all(expSec) as {
        assignment_id: number;
        booking_id: number;
        helper_user_id: number;
      }[];

      for (const row of stale) {
        const upd = db
          .prepare(
            `UPDATE helper_assignments SET status = 'EXPIRED', responded_at = datetime('now') WHERE id = ? AND status = 'PENDING'`
          )
          .run(row.assignment_id);
        if (upd.changes > 0) {
          await autoReassignOrSearchBooking(row.booking_id, 'EXPIRED', row.helper_user_id);
        }
      }
    } catch {
      // ignore transient db locks during shutdown
    }
  })();
}, 5000);
autoDispatchInterval.unref?.();

// ---------- BOOKINGS ----------

apiRouter.post('/bookings', requireAuth, requireRole('PASSENGER'), async (req: AuthenticatedRequest, res: Response) => {
  const {
    passengerName,
    passengerPhone,
    passengerEmail,
    travelType = 'Railway Station',
    pickupLocation,
    pickupLat,
    pickupLng,
    pickupPlaceId = null,
    dropoffLocation,
    dropoffLat,
    dropoffLng,
    dropoffPlaceId = null,
    stops = [],
    travelDate,
    travelTime,
    numBags = 1,
    luggageType = 'Medium',
    luggageWeightKg = 10,
    numPassengers = 1,
    waitingMinutes = 0,
    mobilityAssistance = false,
    wheelchairAssistance = false,
    assistanceCategory = '',
    specialRequirements = '',
    preferredLanguage = 'en',
    estimatedDurationMin = 35,
    paymentMethod = 'UPI',
    upiId = '',
    cancellationPolicyAccepted = false,
  } = req.body;

  if (!passengerName || !passengerPhone || !travelType || !pickupLocation || !dropoffLocation || !travelDate || !travelTime) {
    res.status(400).json({ error: 'All required passenger and journey fields must be filled.' });
    return;
  }

  if (cancellationPolicyAccepted !== true) {
    res.status(400).json({ error: 'Please accept the PortoAssist cancellation policy before confirming your booking.' });
    return;
  }

  const pLat = Number(pickupLat);
  const pLng = Number(pickupLng);
  const dLat = Number(dropoffLat);
  const dLng = Number(dropoffLng);
  if (!isValidLatLng(pLat, pLng) || !isValidLatLng(dLat, dLng)) {
    res.status(400).json({ error: 'Valid geographic coordinates are required for pickup and destination.' });
    return;
  }

  const coordDelta = Math.abs(pLat - dLat) + Math.abs(pLng - dLng);
  if (coordDelta < 0.0001 && String(pickupLocation).trim().toLowerCase() === String(dropoffLocation).trim().toLowerCase()) {
    res.status(400).json({ error: 'Pickup and destination cannot be the exact same location.' });
    return;
  }

  if (stops !== undefined && !Array.isArray(stops)) {
    res.status(400).json({ error: 'Stops must be an array of verified locations.' });
    return;
  }

  const rawStops = Array.isArray(stops) ? stops.slice(0, 5) : [];
  const normalizedStops: Array<{ address: string; lat: number; lng: number; placeId: string | null }> = [];
  for (let i = 0; i < rawStops.length; i++) {
    const item = rawStops[i];
    if (!item) continue;
    const address = String(item.formattedAddress || item.address || '').trim();
    const sLat = Number(item.lat);
    const sLng = Number(item.lng);
    if (!address || !Number.isFinite(sLat) || !Number.isFinite(sLng)) {
      res.status(400).json({ error: `Stop ${i + 1} must include a valid address and coordinates.` });
      return;
    }
    normalizedStops.push({
      address,
      lat: Number(sLat.toFixed(6)),
      lng: Number(sLng.toFixed(6)),
      placeId: item.placeId ? String(item.placeId) : item.place_id ? String(item.place_id) : null,
    });
  }

  const routeChain = [
    { address: String(pickupLocation).trim(), lat: pLat, lng: pLng },
    ...normalizedStops.map((s) => ({ address: s.address, lat: s.lat, lng: s.lng })),
    { address: String(dropoffLocation).trim(), lat: dLat, lng: dLng },
  ];
  for (let i = 0; i < routeChain.length - 1; i++) {
    const cur = routeChain[i];
    const next = routeChain[i + 1];
    const delta = Math.abs(cur.lat - next.lat) + Math.abs(cur.lng - next.lng);
    if (delta < 0.0001 && cur.address.toLowerCase() === next.address.toLowerCase()) {
      res.status(400).json({ error: 'Consecutive stops or endpoints cannot be the exact same location.' });
      return;
    }
  }

  const passenger = db
    .prepare('SELECT id, user_id FROM passengers WHERE user_id = ?')
    .get(req.auth!.userId) as { id: number; user_id: number } | undefined;

  if (!passenger) {
    res.status(400).json({ error: 'Passenger profile not found.' });
    return;
  }

  // Server-authoritative Google Maps route distance + duration calculation (never trust frontend fare/distance)
  const routeMetrics = await computeBookingRouteMetrics(pLat, pLng, dLat, dLng, normalizedStops);
  const resolvedLuggageType = normalizeLuggageType(luggageType);
  const fare = calculateFare({
    travelType: travelType as TravelType,
    distanceKm: routeMetrics.distanceKm,
    numBags: Number(numBags),
    luggageType: resolvedLuggageType,
    luggageWeightKg: Number(luggageWeightKg),
    stopsCount: normalizedStops.length,
    waitingMinutes: Number(waitingMinutes || 0),
    estimatedDurationMin: routeMetrics.durationMin || Number(estimatedDurationMin),
    mobilityAssistance: Boolean(mobilityAssistance),
    wheelchairAssistance: Boolean(wheelchairAssistance),
  });

  // Always auto-match eligible helpers using balanced distance, rating, positive reviews & skill scoring
  const candidates = await findMatchingHelpers({
    pickupLat: pLat,
    pickupLng: pLng,
    numBags: Number(numBags),
    luggageWeightKg: Number(luggageWeightKg),
    mobilityAssistance: Boolean(mobilityAssistance),
    wheelchairAssistance: Boolean(wheelchairAssistance),
    preferredLanguage,
    travelDate,
    travelTime,
    estimatedDurationMin: fare.estimatedDurationMin,
    passengerUserId: passenger.user_id,
  });

  const bookingCode = `PA-${new Date().getFullYear()}-${crypto.randomInt(1000, 9999)}`;
  const otpCode = String(crypto.randomInt(100000, 999999));
  const qrToken = `PA-QR-${bookingCode.slice(-4)}-${otpCode}`;
  const expSec = fare.rates.requestExpirationSeconds;

  const resolvedCategory =
    assistanceCategory ||
    (wheelchairAssistance
      ? 'Wheelchair Assistance'
      : mobilityAssistance
      ? 'Mobility Escort Assistance'
      : 'Luggage Assistance');

  let txResult: { bookingId: number; chosenHelper: (typeof candidates)[number] | null };
  try {
    txResult = db.transaction(() => {
      // Prevent duplicate pending booking submission for exact same trip
      const duplicateTrip = db
        .prepare(
          `SELECT b.id FROM bookings b
           WHERE b.passenger_id = ?
             AND b.travel_date = ?
             AND b.travel_time = ?
             AND LOWER(b.pickup_location) = LOWER(?)
             AND LOWER(b.dropoff_location) = LOWER(?)
             AND b.status IN ('Helper Assigned', 'Searching for Helper')`
        )
        .get(
          passenger.id,
          travelDate,
          travelTime,
          String(pickupLocation).trim(),
          String(dropoffLocation).trim()
        );

      if (duplicateTrip) {
        const dupErr = new Error(
          'An active booking request for this exact pickup, destination, and time already exists.'
        ) as Error & { statusCode?: number };
        dupErr.statusCode = 409;
        throw dupErr;
      }

      // Always automatically pick the highest-ranked eligible helper who is not busy
      let chosenHelper: (typeof candidates)[number] | null = null;
      for (const cand of candidates) {
        if (
          !isHelperBusyOrConflicting(
            cand.helperId,
            travelDate,
            travelTime,
            fare.estimatedDurationMin
          )
        ) {
          chosenHelper = cand;
          break;
        }
      }

      const initialStatus = chosenHelper ? 'Helper Assigned' : 'Searching for Helper';

      const bRes = db
        .prepare(
          `
          INSERT INTO bookings (
            booking_code, passenger_id, assigned_helper_id, passenger_name, passenger_phone, passenger_email,
            travel_type, pickup_location, pickup_lat, pickup_lng, pickup_place_id,
            dropoff_location, dropoff_lat, dropoff_lng, dropoff_place_id,
            travel_date, travel_time, num_bags, luggage_type, luggage_weight_kg, num_passengers,
            mobility_assistance, wheelchair_assistance, assistance_category, special_requirements, preferred_language,
            distance_km, estimated_duration_min, additional_bags_count, stops_count,
            base_fare, distance_fare, luggage_fare, stop_fare, waiting_minutes, waiting_fare,
            mobility_fare, extra_fare, estimated_fare, helper_payment, fare_locked,
            cancellation_policy_accepted, payment_method, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
        `
        )
        .run(
          bookingCode,
          passenger!.id,
          chosenHelper ? chosenHelper.helperId : null,
          passengerName,
          passengerPhone,
          passengerEmail || req.auth!.email,
          travelType,
          pickupLocation,
          pLat,
          pLng,
          pickupPlaceId,
          dropoffLocation,
          dLat,
          dLng,
          dropoffPlaceId,
          travelDate,
          travelTime,
          fare.totalBags,
          fare.luggageType,
          Number(luggageWeightKg),
          Number(numPassengers),
          mobilityAssistance ? 1 : 0,
          wheelchairAssistance ? 1 : 0,
          resolvedCategory,
          specialRequirements,
          preferredLanguage,
          fare.distanceKm,
          fare.estimatedDurationMin,
          fare.additionalBags,
          fare.stopsCount,
          fare.baseFare,
          fare.distanceCharge,
          fare.luggageCharge,
          fare.stopCharge,
          fare.waitingMinutes,
          fare.waitingCharge,
          fare.mobilityCharge,
          fare.durationCharge,
          fare.totalFare,
          fare.helperPayment,
          paymentMethod,
          initialStatus
        );

      const bookingId = Number(bRes.lastInsertRowid);

      if (normalizedStops.length > 0) {
        const insertStop = db.prepare(
          `INSERT INTO booking_stops (booking_id, stop_order, address, lat, lng, place_id) VALUES (?, ?, ?, ?, ?, ?)`
        );
        normalizedStops.forEach((stop, idx) => {
          insertStop.run(bookingId, idx + 1, stop.address, stop.lat, stop.lng, stop.placeId);
        });
      }

      const payStatus =
        paymentMethod === 'UPI' && upiId
          ? 'PAID_SIMULATED'
          : paymentMethod === 'CASH'
          ? 'CASH_DUE'
          : 'PENDING';
      const txRef = `${paymentMethod}-SIM-${crypto.randomInt(100000, 999999)}`;
      db.prepare(
        `INSERT INTO payments (booking_id, amount, method, upi_id, transaction_ref, status, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        bookingId,
        fare.totalFare,
        paymentMethod,
        upiId || null,
        txRef,
        payStatus,
        payStatus === 'PAID_SIMULATED' ? new Date().toISOString() : null
      );

      db.prepare(
        `INSERT INTO otp_verification (booking_id, otp_code, qr_token, is_verified) VALUES (?, ?, ?, 0)`
      ).run(bookingId, otpCode, qrToken);

      if (chosenHelper) {
        db.prepare(
          `INSERT INTO helper_assignments (booking_id, helper_id, assignment_type, match_score, eta_minutes, distance_km, status, expires_at)
           VALUES (?, ?, 'AUTO', ?, ?, ?, 'PENDING', datetime('now', '+' || ? || ' seconds'))`
        ).run(
          bookingId,
          chosenHelper.helperId,
          chosenHelper.matchScore,
          chosenHelper.etaMinutes ?? -1,
          chosenHelper.distanceKm ?? -1,
          expSec
        );
      }

      return { bookingId, chosenHelper };
    })();
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ error: err?.message || 'Unable to create booking.' });
    return;
  }

  const { bookingId, chosenHelper } = txResult;

  createNotification(
    passenger.user_id,
    bookingId,
    chosenHelper ? 'HELPER_ASSIGNED' : 'SEARCHING_HELPER',
    chosenHelper ? `Your Helper Has Been Selected!` : `No Helpers Nearby: ${bookingCode}`,
    chosenHelper
      ? `${chosenHelper.fullName} was automatically selected for ${bookingCode}${chosenHelper.etaMinutes ? ` (ETA ${chosenHelper.etaMinutes} min)` : ''}. Waiting for confirmation.`
      : `Sorry, no available helpers were found near your pickup location. Please try again later.`
  );

  if (chosenHelper) {
    const helperAlert = buildHelperAssignmentNotificationDetails({
      bookingId,
      bookingCode,
      passengerName,
      pickupLocation,
      dropoffLocation,
      stopsCount: normalizedStops.length,
      distanceToPickupKm: chosenHelper.distanceKm,
      numBags: fare.totalBags,
      luggageType: fare.luggageType,
      assistanceRequirements: specialRequirements
        ? `${resolvedCategory} (${specialRequirements})`
        : resolvedCategory,
      bookingFare: fare.totalFare,
      helperPayment: fare.helperPayment,
    });
    createNotification(
      chosenHelper.userId,
      bookingId,
      'NEW_ASSIGNMENT',
      helperAlert.title,
      helperAlert.message
    );
    broadcastEvent('helpers:updated', { reason: 'booking_pending', bookingId });
  }

  broadcastBookingScoped('booking:created', bookingId);
  const fullBooking = formatBookingForViewer(getFullBooking(bookingId), 'PASSENGER');
  res.status(201).json({ booking: fullBooking });
});

// Manual helper selection has been completely removed in favor of automatic smart assignment
apiRouter.post('/bookings/:id/select-helper', requireAuth, requireRole('PASSENGER'), (_req: AuthenticatedRequest, res: Response) => {
  res.status(410).json({
    error: 'Manual helper selection has been removed. PortoAssist automatically assigns the best available helper for every booking.',
  });
});

// ---------- VOICE ASSISTANT NLU & END-TO-END VOICE BOOKING ----------

apiRouter.post('/voice/understand', async (req, res) => {
  const {
    transcript,
    currentStep,
    language = 'en',
    currentLocalDate,
    optionsList,
    conversationContext,
  } = req.body as {
    transcript?: string;
    currentStep?: string;
    language?: string;
    currentLocalDate?: string;
    optionsList?: string[];
    conversationContext?: Record<string, unknown>;
  };

  if (!transcript || !transcript.trim() || !currentStep) {
    res.status(400).json({ error: 'Transcript and currentStep are required.' });
    return;
  }

  try {
    const parsed = await parseVoiceUtteranceWithGemini({
      transcript: transcript.trim(),
      currentStep,
      language,
      currentLocalDate: currentLocalDate || new Date().toISOString().slice(0, 10),
      optionsList,
      conversationContext,
    });
    res.json({ parsed });
  } catch (err: any) {
    const msg = err?.message || 'Voice AI NLU failed.';
    const status = msg.includes('GEMINI_API_KEY_NOT_CONFIGURED') ? 503 : 502;
    res.status(status).json({ error: msg });
  }
});

// Voice-initiated booking strictly requires authenticated PASSENGER session
apiRouter.post('/voice/bookings', requireAuth, requireRole('PASSENGER'), async (req: AuthenticatedRequest, res: Response) => {
  const {
    passengerName,
    passengerPhone,
    passengerEmail,
    travelType = 'Railway Station',
    pickupLocation,
    pickupLat,
    pickupLng,
    pickupPlaceId = null,
    dropoffLocation,
    dropoffLat,
    dropoffLng,
    dropoffPlaceId = null,
    travelDate,
    travelTime,
    numBags = 1,
    luggageType = 'Medium',
    luggageWeightKg,
    numPassengers = 1,
    mobilityAssistance = true,
    wheelchairAssistance = false,
    assistanceCategory = 'Visually Impaired Passenger Assistance',
    specialRequirements = '',
    preferredLanguage = 'en',
    estimatedDurationMin = 35,
    paymentMethod = 'CASH',
    upiId = '',
    cancellationPolicyAccepted = true,
  } = req.body;

  if (!pickupLocation || !dropoffLocation || !travelDate || !travelTime) {
    res.status(400).json({ error: 'All voice booking fields are required before confirmation.' });
    return;
  }

  const pLat = Number(pickupLat);
  const pLng = Number(pickupLng);
  const dLat = Number(dropoffLat);
  const dLng = Number(dropoffLng);
  if (!isValidLatLng(pLat, pLng) || !isValidLatLng(dLat, dLng)) {
    res.status(400).json({ error: 'Valid GPS/Google Maps coordinates are required.' });
    return;
  }

  const coordDelta = Math.abs(pLat - dLat) + Math.abs(pLng - dLng);
  if (
    coordDelta < 0.0001 &&
    String(pickupLocation).trim().toLowerCase() === String(dropoffLocation).trim().toLowerCase()
  ) {
    res.status(400).json({ error: 'Pickup and destination cannot be the exact same location.' });
    return;
  }

  const accountUser = db
    .prepare('SELECT id, full_name, email, phone FROM users WHERE id = ?')
    .get(req.auth!.userId) as
    | { id: number; full_name: string; email: string; phone: string }
    | undefined;

  const passenger = db
    .prepare('SELECT id, user_id FROM passengers WHERE user_id = ?')
    .get(req.auth!.userId) as { id: number; user_id: number } | undefined;

  if (!passenger || !accountUser) {
    res.status(400).json({ error: 'Authenticated passenger profile not found.' });
    return;
  }

  const resolvedName = String(passengerName || accountUser.full_name).trim();
  const resolvedPhone = String(passengerPhone || accountUser.phone).trim();
  const resolvedEmail = String(passengerEmail || accountUser.email).trim();

  const bagsCount = Math.max(0, Number(numBags) || 0);
  const resolvedWeight =
    typeof luggageWeightKg === 'number' && luggageWeightKg > 0
      ? luggageWeightKg
      : Math.max(5, bagsCount * 12);

  const routeMetrics = await computeBookingRouteMetrics(pLat, pLng, dLat, dLng, []);

  const validTravelType: TravelType =
    travelType === 'Airport' || travelType === 'Bus Station' ? travelType : 'Railway Station';

  const normalizedPayMethod: 'UPI' | 'CASH' =
    String(paymentMethod).toUpperCase() === 'UPI' ? 'UPI' : 'CASH';

  const fare = calculateFare({
    travelType: validTravelType,
    distanceKm: routeMetrics.distanceKm,
    numBags: bagsCount,
    luggageType: normalizeLuggageType(luggageType),
    luggageWeightKg: resolvedWeight,
    stopsCount: 0,
    waitingMinutes: 0,
    estimatedDurationMin: routeMetrics.durationMin || Number(estimatedDurationMin) || 35,
    mobilityAssistance: Boolean(mobilityAssistance),
    wheelchairAssistance: Boolean(wheelchairAssistance),
  });

  const candidates = await findMatchingHelpers({
    pickupLat: pLat,
    pickupLng: pLng,
    numBags: Math.max(1, bagsCount),
    luggageWeightKg: resolvedWeight,
    mobilityAssistance: Boolean(mobilityAssistance),
    wheelchairAssistance: Boolean(wheelchairAssistance),
    preferredLanguage,
    travelDate,
    travelTime,
    estimatedDurationMin: fare.estimatedDurationMin,
    passengerUserId: passenger.user_id,
  });

  const bookingCode = `PA-${new Date().getFullYear()}-${crypto.randomInt(1000, 9999)}`;
  const otpCode = String(crypto.randomInt(100000, 999999));
  const qrToken = `PA-QR-${bookingCode.slice(-4)}-${otpCode}`;
  const expSec = fare.rates.requestExpirationSeconds;

  const voiceTx = db.transaction(() => {
    const chosenHelper = candidates[0] || null;
    const initialStatus = chosenHelper ? 'Helper Assigned' : 'Searching for Helper';

    const bRes = db
      .prepare(
        `
        INSERT INTO bookings (
          booking_code, passenger_id, assigned_helper_id, passenger_name, passenger_phone, passenger_email,
          travel_type, pickup_location, pickup_lat, pickup_lng, pickup_place_id,
          dropoff_location, dropoff_lat, dropoff_lng, dropoff_place_id,
          travel_date, travel_time, num_bags, luggage_type, luggage_weight_kg, num_passengers,
          mobility_assistance, wheelchair_assistance, assistance_category, special_requirements, preferred_language,
          distance_km, estimated_duration_min, additional_bags_count, stops_count,
          base_fare, distance_fare, luggage_fare, stop_fare, waiting_minutes, waiting_fare,
          mobility_fare, extra_fare, estimated_fare, helper_payment, fare_locked,
          cancellation_policy_accepted, payment_method, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `
      )
      .run(
        bookingCode,
        passenger!.id,
        chosenHelper ? chosenHelper.helperId : null,
        resolvedName,
        resolvedPhone,
        resolvedEmail,
        validTravelType,
        String(pickupLocation).trim(),
        pLat,
        pLng,
        pickupPlaceId,
        String(dropoffLocation).trim(),
        dLat,
        dLng,
        dropoffPlaceId,
        travelDate,
        travelTime,
        bagsCount,
        fare.luggageType,
        resolvedWeight,
        Math.max(1, Number(numPassengers) || 1),
        mobilityAssistance ? 1 : 0,
        wheelchairAssistance ? 1 : 0,
        assistanceCategory,
        specialRequirements || '',
        preferredLanguage,
        fare.distanceKm,
        fare.estimatedDurationMin,
        fare.additionalBags,
        0,
        fare.baseFare,
        fare.distanceCharge,
        fare.luggageCharge,
        fare.stopCharge,
        0,
        fare.waitingCharge,
        fare.mobilityCharge,
        fare.durationCharge,
        fare.totalFare,
        fare.helperPayment,
        cancellationPolicyAccepted ? 1 : 0,
        normalizedPayMethod,
        initialStatus
      );

    const newBookingId = Number(bRes.lastInsertRowid);
    const payStatus =
      normalizedPayMethod === 'UPI' ? (upiId ? 'PAID_SIMULATED' : 'PENDING') : 'CASH_DUE';
    const txRef = `VOICE-${normalizedPayMethod}-${crypto.randomInt(100000, 999999)}`;
    db.prepare(
      `INSERT INTO payments (booking_id, amount, method, upi_id, transaction_ref, status, paid_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      newBookingId,
      fare.totalFare,
      normalizedPayMethod,
      upiId || null,
      txRef,
      payStatus,
      payStatus === 'PAID_SIMULATED' ? new Date().toISOString() : null
    );

    db.prepare(
      `INSERT INTO otp_verification (booking_id, otp_code, qr_token, is_verified) VALUES (?, ?, ?, 0)`
    ).run(newBookingId, otpCode, qrToken);

    if (chosenHelper) {
      db.prepare(
        `INSERT INTO helper_assignments (booking_id, helper_id, assignment_type, match_score, eta_minutes, distance_km, status, expires_at)
         VALUES (?, ?, 'AUTO', ?, ?, ?, 'PENDING', datetime('now', '+' || ? || ' seconds'))`
      ).run(
        newBookingId,
        chosenHelper.helperId,
        chosenHelper.matchScore,
        chosenHelper.etaMinutes ?? -1,
        chosenHelper.distanceKm ?? -1,
        expSec
      );
    }

    return { bookingId: newBookingId, chosenHelper };
  });

  const { bookingId, chosenHelper } = voiceTx();
  createNotification(
    passenger.user_id,
    bookingId,
    'VOICE_BOOKING_CONFIRMED',
    `Voice Booking Confirmed: ${bookingCode}`,
    chosenHelper
      ? `Matched with ${chosenHelper.fullName}${chosenHelper.etaMinutes ? ` (ETA ${chosenHelper.etaMinutes} min)` : ''}. Handover OTP: ${otpCode}.`
      : `Sorry, no available helpers were found near your pickup location. Please try again later. Handover OTP: ${otpCode}.`
  );

  if (chosenHelper) {
    const helperAlert = buildHelperAssignmentNotificationDetails({
      bookingId,
      bookingCode,
      passengerName: resolvedName,
      pickupLocation: String(pickupLocation).trim(),
      dropoffLocation: String(dropoffLocation).trim(),
      stopsCount: 0,
      distanceToPickupKm: chosenHelper.distanceKm,
      numBags: bagsCount,
      luggageType: fare.luggageType,
      assistanceRequirements: specialRequirements
        ? `${assistanceCategory} (${specialRequirements})`
        : assistanceCategory,
      bookingFare: fare.totalFare,
      helperPayment: fare.helperPayment,
    });
    createNotification(
      chosenHelper.userId,
      bookingId,
      'NEW_ASSIGNMENT',
      helperAlert.title,
      helperAlert.message
    );
    broadcastEvent('helpers:updated', { reason: 'booking_pending', bookingId });
  }

  broadcastBookingScoped('booking:created', bookingId);
  const fullBooking = formatBookingForViewer(getFullBooking(bookingId), 'PASSENGER');
  res.status(201).json({ booking: fullBooking });
});

apiRouter.get('/voice/bookings', requireAuth, requireRole('PASSENGER'), (req: AuthenticatedRequest, res: Response) => {
  const codeQuery = String(req.query.bookingCode || '').trim().toUpperCase();
  const ids = db
    .prepare(
      `SELECT b.id FROM bookings b JOIN passengers p ON p.id = b.passenger_id
       WHERE p.user_id = ? ${codeQuery ? 'AND UPPER(b.booking_code) = ?' : ''}
       ORDER BY b.id DESC LIMIT 10`
    )
    .all(...(codeQuery ? [req.auth!.userId, codeQuery] : [req.auth!.userId])) as { id: number }[];

  const bookings = ids
    .map((r) => formatBookingForViewer(getFullBooking(r.id), 'PASSENGER'))
    .filter(Boolean);
  res.json({ bookings });
});

apiRouter.patch('/voice/bookings/:code/cancel', requireAuth, requireRole('PASSENGER'), (req: AuthenticatedRequest, res: Response) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const { reason = 'Cancelled via voice assistant', paymentAuthorized = false } = (req.body || {}) as {
    reason?: string;
    paymentAuthorized?: boolean;
  };
  const bookingRow = db
    .prepare('SELECT id FROM bookings WHERE UPPER(booking_code) = ? OR id = ?')
    .get(code, Number(code) || -1) as { id: number } | undefined;

  if (!bookingRow) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }

  const booking = getFullBooking(bookingRow.id) as Record<string, any>;
  if (booking.passenger_user_id !== req.auth!.userId) {
    res.status(403).json({ error: 'You can only cancel your own bookings.' });
    return;
  }
  if (booking.status === 'Booking Cancelled') {
    res.status(409).json({ error: 'This booking has already been cancelled.' });
    return;
  }
  if (booking.status === 'Assistance Completed') {
    res.status(409).json({ error: 'Completed bookings cannot be cancelled.' });
    return;
  }

  const quote = calculateCancellationQuote(booking);
  if (quote.cancellationFee > 0 && booking.cancellation_policy_accepted !== 1 && paymentAuthorized !== true) {
    res.status(400).json({
      error: quote.warningMessage,
      cancellationQuote: quote,
    });
    return;
  }

  const prevHelperUserId = booking.assignment?.helper_user_id
    ? Number(booking.assignment.helper_user_id)
    : null;
  const normalizedReason = String(reason || '').trim() || 'Cancelled via voice assistant';
  const chargeStatus = quote.cancellationFee === 0 ? 'WAIVED' : quote.chargeStatusPreview;

  db.transaction(() => {
    db.prepare(
      `UPDATE bookings
       SET status = 'Booking Cancelled',
           assigned_helper_id = CASE WHEN status IN ('Helper Assigned', 'Searching for Helper', 'Booking Requested') THEN NULL ELSE assigned_helper_id END,
           cancelled_at = datetime('now'),
           cancellation_reason = ?,
           cancellation_fee = ?,
           cancellation_charge_status = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(normalizedReason, quote.cancellationFee, chargeStatus, bookingRow.id);
    db.prepare(`UPDATE helper_assignments SET status = 'CANCELLED', responded_at = datetime('now') WHERE booking_id = ? AND status IN ('PENDING', 'ACCEPTED')`).run(bookingRow.id);
    db.prepare(`UPDATE helpers SET current_booking_id = NULL WHERE current_booking_id = ?`).run(bookingRow.id);
    if (quote.cancellationFee === 0) {
      db.prepare(`UPDATE payments SET status = CASE WHEN status = 'PAID_SIMULATED' THEN 'REFUNDED' ELSE status END WHERE booking_id = ?`).run(bookingRow.id);
    } else {
      db.prepare(
        `UPDATE payments
         SET amount = ?,
             status = CASE WHEN ? = 'CASH' THEN 'CASH_DUE' ELSE 'PAID_SIMULATED' END,
             paid_at = COALESCE(paid_at, datetime('now'))
         WHERE booking_id = ?`
      ).run(quote.cancellationFee, booking.payment_method, bookingRow.id);
    }
  })();

  createNotification(
    booking.passenger_user_id,
    bookingRow.id,
    'BOOKING_CANCELLED',
    `Voice Booking Cancelled: ${booking.booking_code}`,
    quote.cancellationFee > 0
      ? `Cancelled via voice assistant. Cancellation fee recorded: ₹${quote.cancellationFee}.`
      : 'Your booking was cancelled through the voice assistant with ₹0 cancellation fee.'
  );

  if (prevHelperUserId) {
    createNotification(
      prevHelperUserId,
      bookingRow.id,
      'BOOKING_CANCELLED',
      `Cancelled: ${booking.booking_code}`,
      `Passenger cancelled assistance request ${booking.booking_code}.`
    );
  }

  broadcastBookingScoped('booking:updated', bookingRow.id);
  if (prevHelperUserId) {
    broadcastEvent('booking:updated', formatBookingForViewer(getFullBooking(bookingRow.id), 'HELPER'), [prevHelperUserId]);
  }
  broadcastEvent('helpers:updated', { reason: 'booking_cancelled', bookingId: bookingRow.id });
  const updated = formatBookingForViewer(getFullBooking(bookingRow.id), 'PASSENGER');
  res.json({ booking: updated, cancellationQuote: quote });
});

apiRouter.get('/bookings', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { role, userId } = req.auth!;
  let bookingIds: { id: number }[] = [];

  if (role === 'PASSENGER') {
    bookingIds = db
      .prepare(
        `SELECT b.id FROM bookings b
         JOIN passengers p ON p.id = b.passenger_id
         WHERE p.user_id = ?
         ORDER BY b.id DESC`
      )
      .all(userId) as { id: number }[];
  } else {
    bookingIds = db
      .prepare(
        `SELECT DISTINCT b.id FROM bookings b
         JOIN helper_assignments ha ON ha.booking_id = b.id
         JOIN helpers h ON h.id = ha.helper_id
         WHERE h.user_id = ? AND ha.status NOT IN ('REJECTED', 'TIMEOUT', 'EXPIRED', 'CANCELLED')
         ORDER BY b.id DESC`
      )
      .all(userId) as { id: number }[];
  }

  const bookings = bookingIds
    .map((r) => formatBookingForViewer(getFullBooking(r.id), role === 'HELPER' ? 'HELPER' : 'PASSENGER'))
    .filter(Boolean);
  res.json({ bookings });
});

apiRouter.get('/bookings/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const booking = getFullBooking(Number(req.params.id)) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }
  const { role, userId } = req.auth!;
  if (
    (role === 'PASSENGER' && booking.passenger_user_id !== userId) ||
    (role === 'HELPER' && booking.assignment?.helper_user_id !== userId)
  ) {
    res.status(403).json({ error: 'You are not authorized to access this booking.' });
    return;
  }
  res.json({
    booking: formatBookingForViewer(booking, role === 'HELPER' ? 'HELPER' : 'PASSENGER'),
  });
});

// Fare immutability guard: direct fare mutations are rejected after confirmation
apiRouter.patch('/bookings/:id/fare', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  res.status(403).json({
    error: 'Booking fare is locked after confirmation and cannot be modified without passenger approval.',
  });
});

// Request a passenger-approved fare revision (e.g., extra waiting time or additional bags/stops added mid-trip)
apiRouter.post('/bookings/:id/request-fare-revision', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const { numBags, stopsCount, waitingMinutes } = req.body as {
    numBags?: number;
    stopsCount?: number;
    waitingMinutes?: number;
  };

  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }
  const isOwnerPassenger = req.auth!.role === 'PASSENGER' && booking.passenger_user_id === req.auth!.userId;
  const isAssignedHelper = req.auth!.role === 'HELPER' && booking.assignment?.helper_user_id === req.auth!.userId;
  if (!isOwnerPassenger && !isAssignedHelper) {
    res.status(403).json({ error: 'You are not authorized to request a fare revision for this booking.' });
    return;
  }
  if (booking.status === 'Booking Cancelled' || booking.status === 'Assistance Completed') {
    res.status(409).json({ error: 'Cannot revise fare on a finalized booking.' });
    return;
  }

  const nextFare = calculateFare({
    travelType: booking.travel_type,
    distanceKm: booking.distance_km,
    numBags: typeof numBags === 'number' && Number.isFinite(numBags) ? numBags : booking.num_bags,
    luggageType: booking.luggage_type,
    stopsCount: typeof stopsCount === 'number' && Number.isFinite(stopsCount) ? stopsCount : booking.stops_count,
    waitingMinutes:
      typeof waitingMinutes === 'number' && Number.isFinite(waitingMinutes)
        ? waitingMinutes
        : booking.waiting_minutes,
    estimatedDurationMin: booking.estimated_duration_min,
  });

  db.prepare(
    `UPDATE bookings
     SET revised_fare = ?, revised_helper_payment = ?, revised_fare_status = 'PENDING_APPROVAL', updated_at = datetime('now')
     WHERE id = ?`
  ).run(nextFare.totalFare, nextFare.helperPayment, bookingId);

  createNotification(
    booking.passenger_user_id,
    bookingId,
    'FARE_REVISION_REQUESTED',
    `Fare Revision Requested: ${booking.booking_code}`,
    `A fare update from ₹${booking.estimated_fare} to ₹${nextFare.totalFare} awaits your approval.`
  );

  broadcastBookingScoped('booking:updated', bookingId);
  const viewerRole = req.auth!.role === 'HELPER' ? 'HELPER' : 'PASSENGER';
  res.json({ booking: formatBookingForViewer(getFullBooking(bookingId), viewerRole), revisedBreakdown: nextFare });
});

// Only the booking passenger can approve or decline a pending fare revision
apiRouter.post('/bookings/:id/approve-fare', requireAuth, requireRole('PASSENGER'), (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const { approve, numBags, stopsCount, waitingMinutes } = req.body as {
    approve?: boolean;
    numBags?: number;
    stopsCount?: number;
    waitingMinutes?: number;
  };

  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }
  if (booking.passenger_user_id !== req.auth!.userId) {
    res.status(403).json({ error: 'Only the passenger can approve a revised fare.' });
    return;
  }
  if (booking.revised_fare_status !== 'PENDING_APPROVAL' && typeof approve !== 'boolean') {
    res.status(400).json({ error: 'No pending fare revision found.' });
    return;
  }

  if (approve === false) {
    db.prepare(
      `UPDATE bookings SET revised_fare_status = 'DECLINED', revised_fare = NULL, revised_helper_payment = NULL, updated_at = datetime('now') WHERE id = ?`
    ).run(bookingId);
    broadcastBookingScoped('booking:updated', bookingId);
    res.json({ booking: formatBookingForViewer(getFullBooking(bookingId), 'PASSENGER') });
    return;
  }

  const nextBreakdown = calculateFare({
    travelType: booking.travel_type,
    distanceKm: booking.distance_km,
    numBags: typeof numBags === 'number' && Number.isFinite(numBags) ? numBags : booking.num_bags,
    luggageType: booking.luggage_type,
    stopsCount: typeof stopsCount === 'number' && Number.isFinite(stopsCount) ? stopsCount : booking.stops_count,
    waitingMinutes:
      typeof waitingMinutes === 'number' && Number.isFinite(waitingMinutes)
        ? waitingMinutes
        : booking.waiting_minutes,
    estimatedDurationMin: booking.estimated_duration_min,
  });

  const finalFare =
    booking.revised_fare_status === 'PENDING_APPROVAL' && booking.revised_fare !== null && numBags === undefined && stopsCount === undefined && waitingMinutes === undefined
      ? Number(booking.revised_fare)
      : nextBreakdown.totalFare;
  const finalHelperPay =
    booking.revised_fare_status === 'PENDING_APPROVAL' && booking.revised_helper_payment !== null && numBags === undefined && stopsCount === undefined && waitingMinutes === undefined
      ? Number(booking.revised_helper_payment)
      : nextBreakdown.helperPayment;

  db.transaction(() => {
    db.prepare(
      `UPDATE bookings
       SET num_bags = ?, additional_bags_count = ?, stops_count = ?, stop_fare = ?,
           waiting_minutes = ?, waiting_fare = ?, luggage_fare = ?, extra_fare = ?,
           estimated_fare = ?, helper_payment = ?, fare_locked = 1,
           revised_fare = NULL, revised_helper_payment = NULL, revised_fare_status = 'APPROVED',
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(
      nextBreakdown.totalBags,
      nextBreakdown.additionalBags,
      nextBreakdown.stopsCount,
      nextBreakdown.stopCharge,
      nextBreakdown.waitingMinutes,
      nextBreakdown.waitingCharge,
      nextBreakdown.luggageCharge,
      nextBreakdown.durationCharge,
      finalFare,
      finalHelperPay,
      bookingId
    );
    db.prepare(`UPDATE payments SET amount = ? WHERE booking_id = ?`).run(finalFare, bookingId);
  })();

  broadcastBookingScoped('booking:updated', bookingId);
  res.json({ booking: formatBookingForViewer(getFullBooking(bookingId), 'PASSENGER') });
});

apiRouter.post('/bookings/:id/retry-match', requireAuth, requireRole('PASSENGER'), async (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }
  if (booking.passenger_user_id !== req.auth!.userId) {
    res.status(403).json({ error: 'You can only retry matching for your own bookings.' });
    return;
  }
  if (
    booking.status === 'Booking Cancelled' ||
    booking.status === 'Assistance Completed' ||
    booking.assignment?.status === 'ACCEPTED'
  ) {
    res.status(400).json({ error: 'Booking already has an accepted helper or is finalized.' });
    return;
  }

  const { helpers: candidates, diagnostics } = await findMatchingHelpersWithDiagnostics({
    pickupLat: booking.pickup_lat,
    pickupLng: booking.pickup_lng,
    numBags: booking.num_bags,
    luggageWeightKg: booking.luggage_weight_kg,
    mobilityAssistance: Boolean(booking.mobility_assistance),
    wheelchairAssistance: Boolean(booking.wheelchair_assistance),
    preferredLanguage: booking.preferred_language,
    travelDate: booking.travel_date,
    travelTime: booking.travel_time,
    estimatedDurationMin: booking.estimated_duration_min,
    excludeHelperIds: Array.isArray(booking.excluded_helper_ids) ? booking.excluded_helper_ids : undefined,
    passengerUserId: booking.passenger_user_id,
  });

  const expSec = getPricingConfig().requestExpirationSeconds;

  const nextHelper = db.transaction(() => {
    let picked: (typeof candidates)[number] | null = null;
    for (const cand of candidates) {
      if (
        !isHelperBusyOrConflicting(
          cand.helperId,
          booking.travel_date,
          booking.travel_time,
          booking.estimated_duration_min
        )
      ) {
        picked = cand;
        break;
      }
    }

    if (!picked) {
      db.prepare(
        `UPDATE bookings SET status = 'Searching for Helper', assigned_helper_id = NULL, updated_at = datetime('now') WHERE id = ?`
      ).run(bookingId);
      return null;
    }

    db.prepare(`UPDATE helper_assignments SET status = 'CANCELLED' WHERE booking_id = ? AND status = 'PENDING'`).run(bookingId);
    db.prepare(
      `INSERT INTO helper_assignments (booking_id, helper_id, assignment_type, match_score, eta_minutes, distance_km, status, expires_at)
       VALUES (?, ?, 'AUTO', ?, ?, ?, 'PENDING', datetime('now', '+' || ? || ' seconds'))`
    ).run(bookingId, picked.helperId, picked.matchScore, picked.etaMinutes ?? -1, picked.distanceKm ?? -1, expSec);
    db.prepare(
      `UPDATE bookings SET status = 'Helper Assigned', assigned_helper_id = ?, last_assignment_outcome = 'NONE', updated_at = datetime('now') WHERE id = ?`
    ).run(picked.helperId, bookingId);
    return picked;
  })();

  if (!nextHelper) {
    const updated = formatBookingForViewer(getFullBooking(bookingId), 'PASSENGER');
    res.json({
      booking: updated,
      matched: false,
      diagnostics,
      message:
        diagnostics.reasonMessage ||
        'Sorry, no available helpers were found near your pickup location. Please try again later.',
    });
    return;
  }

  const ratingLabel = nextHelper.rating !== null ? ` (${nextHelper.rating}★)` : '';
  createNotification(
    booking.passenger_user_id,
    bookingId,
    'HELPER_ASSIGNED',
    `Your Helper Has Been Selected!`,
    `${nextHelper.fullName}${ratingLabel} has been automatically matched to ${booking.booking_code}. Waiting for confirmation.`
  );
  const retryReqLabel =
    booking.assistance_category ||
    (booking.wheelchair_assistance
      ? 'Wheelchair Assistance'
      : booking.mobility_assistance
      ? 'Mobility Escort Assistance'
      : 'Luggage Assistance');
  const helperAlert = buildHelperAssignmentNotificationDetails({
    bookingId,
    bookingCode: booking.booking_code,
    passengerName: booking.passenger_name,
    pickupLocation: booking.pickup_location,
    dropoffLocation: booking.dropoff_location,
    stopsCount: Number(booking.stops_count || 0),
    distanceToPickupKm: nextHelper.distanceKm,
    numBags: Number(booking.num_bags || 1),
    luggageType: booking.luggage_type || 'Medium',
    assistanceRequirements: booking.special_requirements
      ? `${retryReqLabel} (${booking.special_requirements})`
      : retryReqLabel,
    bookingFare: Number(booking.estimated_fare),
    helperPayment: Number(booking.helper_payment),
  });
  createNotification(
    nextHelper.userId,
    bookingId,
    'NEW_ASSIGNMENT',
    helperAlert.title,
    helperAlert.message
  );

  broadcastBookingScoped('booking:updated', bookingId);
  broadcastEvent('helpers:updated', { reason: 'booking_pending', bookingId });
  const updated = formatBookingForViewer(getFullBooking(bookingId), 'PASSENGER');
  res.json({ booking: updated, matched: true, diagnostics });
});

apiRouter.get('/bookings/:id/cancellation-quote', requireAuth, requireRole('PASSENGER'), (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }
  if (booking.passenger_user_id !== req.auth!.userId) {
    res.status(403).json({ error: 'Only the booking passenger can request a cancellation quote.' });
    return;
  }
  if (booking.status === 'Booking Cancelled' || booking.status === 'Assistance Completed') {
    res.status(409).json({ error: 'This booking is already finalized and cannot be cancelled.' });
    return;
  }
  const quote = calculateCancellationQuote(booking);
  res.json({ quote });
});

apiRouter.patch('/bookings/:id/cancel', requireAuth, requireRole('PASSENGER'), (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const { reason = '', confirmCancellation = true, paymentAuthorized = false } = (req.body || {}) as {
    reason?: string;
    confirmCancellation?: boolean;
    paymentAuthorized?: boolean;
  };

  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }

  if (booking.passenger_user_id !== req.auth!.userId) {
    res.status(403).json({ error: 'Only the booking passenger can cancel this booking.' });
    return;
  }

  if (booking.status === 'Booking Cancelled') {
    res.status(409).json({ error: 'This booking has already been cancelled.' });
    return;
  }
  if (booking.status === 'Assistance Completed') {
    res.status(409).json({ error: 'Completed bookings cannot be cancelled.' });
    return;
  }
  if (confirmCancellation === false) {
    res.status(400).json({ error: 'Cancellation confirmation is required.' });
    return;
  }

  const quote = calculateCancellationQuote(booking);
  if (quote.cancellationFee > 0 && booking.cancellation_policy_accepted !== 1 && paymentAuthorized !== true) {
    res.status(400).json({
      error: 'Please review and authorize the applicable cancellation fee before confirming cancellation.',
      cancellationQuote: quote,
    });
    return;
  }

  const prevHelperUserId = booking.assignment?.helper_user_id
    ? Number(booking.assignment.helper_user_id)
    : null;
  const normalizedReason = String(reason || '').trim() || 'Cancelled by passenger';
  const chargeStatus = quote.cancellationFee === 0 ? 'WAIVED' : quote.chargeStatusPreview;

  db.transaction(() => {
    const cancelRes = db
      .prepare(
        `UPDATE bookings
         SET status = 'Booking Cancelled',
             assigned_helper_id = CASE WHEN status IN ('Helper Assigned', 'Searching for Helper', 'Booking Requested') THEN NULL ELSE assigned_helper_id END,
             cancelled_at = datetime('now'),
             cancellation_reason = ?,
             cancellation_fee = ?,
             cancellation_charge_status = ?,
             updated_at = datetime('now')
         WHERE id = ? AND status NOT IN ('Booking Cancelled', 'Assistance Completed')`
      )
      .run(normalizedReason, quote.cancellationFee, chargeStatus, bookingId);

    if (cancelRes.changes === 0) {
      return;
    }

    db.prepare(`UPDATE helper_assignments SET status = 'CANCELLED', responded_at = datetime('now') WHERE booking_id = ? AND status IN ('PENDING', 'ACCEPTED')`).run(bookingId);
    db.prepare(`UPDATE helpers SET current_booking_id = NULL WHERE current_booking_id = ?`).run(bookingId);

    if (quote.cancellationFee === 0) {
      db.prepare(`UPDATE payments SET status = CASE WHEN status = 'PAID_SIMULATED' THEN 'REFUNDED' ELSE status END WHERE booking_id = ?`).run(bookingId);
    } else {
      db.prepare(
        `UPDATE payments
         SET amount = ?,
             status = CASE WHEN ? = 'CASH' THEN 'CASH_DUE' ELSE 'PAID_SIMULATED' END,
             paid_at = COALESCE(paid_at, datetime('now'))
         WHERE booking_id = ?`
      ).run(quote.cancellationFee, booking.payment_method, bookingId);
    }
  })();

  createNotification(
    booking.passenger_user_id,
    bookingId,
    'BOOKING_CANCELLED',
    `Booking Cancelled: ${booking.booking_code}`,
    quote.cancellationFee > 0
      ? `Your booking has been cancelled (${normalizedReason}). Cancellation fee recorded: ₹${quote.cancellationFee} (${quote.chargeStatusPreview}).`
      : `Your booking has been cancelled (${normalizedReason}) with ₹0 cancellation fee. Any simulated UPI payment has been refunded.`
  );

  if (prevHelperUserId) {
    createNotification(
      prevHelperUserId,
      bookingId,
      'BOOKING_CANCELLED',
      `Cancelled: ${booking.booking_code}`,
      `Passenger cancelled assistance request ${booking.booking_code} (${normalizedReason}).`
    );
  }

  broadcastBookingScoped('booking:updated', bookingId);
  if (prevHelperUserId) {
    broadcastEvent('booking:updated', formatBookingForViewer(getFullBooking(bookingId), 'HELPER'), [prevHelperUserId]);
  }
  broadcastEvent('helpers:updated', { reason: 'booking_cancelled', bookingId });
  const updated = formatBookingForViewer(getFullBooking(bookingId), 'PASSENGER');
  res.json({ booking: updated, cancellationQuote: quote });
});

apiRouter.patch('/bookings/:id/status', requireAuth, requireRole('HELPER'), (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const { status } = req.body as { status: string };
  const validStatuses = [
    'Helper Accepted',
    'Helper On the Way',
    'Helper Arrived',
    'Assistance Started',
    'Assistance Completed',
  ];
  if (!validStatuses.includes(status)) {
    res.status(400).json({ error: 'Invalid booking status transition.' });
    return;
  }

  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }
  const helperRow = db.prepare('SELECT id FROM helpers WHERE user_id = ?').get(req.auth!.userId) as { id: number } | undefined;
  const isAssignedToMe =
    (booking.assignment && booking.assignment.helper_user_id === req.auth!.userId) ||
    (helperRow && booking.assigned_helper_id === helperRow.id);
  if (!isAssignedToMe) {
    res.status(403).json({ error: 'Only the assigned helper can update this booking status.' });
    return;
  }
  if (booking.status === 'Booking Cancelled' || booking.status === 'Assistance Completed') {
    res.status(409).json({ error: `Cannot update status on a ${booking.status.toLowerCase()} booking.` });
    return;
  }
  if (!booking.assignment || booking.assignment.status !== 'ACCEPTED') {
    res.status(409).json({ error: 'Accept the booking request before updating trip progress.' });
    return;
  }

  if (status === 'Assistance Completed') {
    const otpRow = db.prepare('SELECT is_verified FROM otp_verification WHERE booking_id = ?').get(bookingId) as { is_verified: number } | undefined;
    if (!otpRow || otpRow.is_verified === 0) {
      res.status(400).json({ error: 'Verify passenger OTP or QR code before marking assistance completed.' });
      return;
    }
  }

  db.transaction(() => {
    db.prepare(`UPDATE bookings SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(status, bookingId);
    if (status === 'Assistance Completed' && booking.assignment) {
      db.prepare(`UPDATE helper_assignments SET status = 'COMPLETED' WHERE id = ?`).run(booking.assignment.id);
      db.prepare(`UPDATE helpers SET completed_jobs = completed_jobs + 1, current_booking_id = NULL WHERE id = ?`).run(
        booking.assignment.helper_id
      );
    }
  })();

  let notifTitle = `${booking.booking_code}: ${status}`;
  let notifMessage = `Your booking status is now "${status}".`;
  if (status === 'Helper Arrived') {
    notifTitle = `Helper Arrived: ${booking.booking_code}`;
    notifMessage = 'Helper has arrived at your pickup location.';
  } else if (status === 'Helper On the Way') {
    notifTitle = `Helper On the Way: ${booking.booking_code}`;
    notifMessage = `${booking.assignment.helper_name} is now on the way to ${booking.pickup_location}.`;
  }

  createNotification(
    booking.passenger_user_id,
    bookingId,
    'STATUS_UPDATE',
    notifTitle,
    notifMessage
  );

  broadcastBookingScoped('booking:updated', bookingId);
  if (status === 'Assistance Completed') {
    broadcastEvent('helpers:updated', { reason: 'booking_completed', bookingId });
  }
  const updated = formatBookingForViewer(getFullBooking(bookingId), 'HELPER');
  res.json({ booking: updated });
});

// Helper updates real-time GPS location (active only after acceptance & before completion/cancellation)
apiRouter.patch('/bookings/:id/location', requireAuth, requireRole('HELPER'), async (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const { lat, lng, locationLabel, fromBrowserGps = false } = req.body;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    res.status(400).json({ error: 'Valid latitude and longitude numbers are required.' });
    return;
  }

  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Assigned booking not found.' });
    return;
  }
  const helperRow = db.prepare('SELECT id FROM helpers WHERE user_id = ?').get(req.auth!.userId) as { id: number } | undefined;
  const isAssignedToMe =
    (booking.assignment && booking.assignment.helper_user_id === req.auth!.userId) ||
    (helperRow && booking.assigned_helper_id === helperRow.id);
  if (!isAssignedToMe) {
    res.status(403).json({ error: 'Only the assigned helper can broadcast location for this booking.' });
    return;
  }
  const activeTrackingStatuses = ['Helper Accepted', 'Helper On the Way', 'Helper Arrived', 'Assistance Started'];
  if (!booking.assignment || booking.assignment.status !== 'ACCEPTED' || !activeTrackingStatuses.includes(String(booking.status))) {
    res.status(409).json({
      error: 'Live location sharing is only active after helper acceptance and before booking completion or cancellation.',
    });
    return;
  }

  const helperId = booking.assignment.helper_id;
  if (fromBrowserGps === true) {
    db.prepare(
      `UPDATE helpers
       SET lat = ?, lng = ?, gps_lat = ?, gps_lng = ?, gps_updated_at = datetime('now'),
           current_location = COALESCE(?, current_location)
       WHERE id = ?`
    ).run(lat, lng, lat, lng, locationLabel || null, helperId);
  } else {
    db.prepare(
      `UPDATE helpers SET lat = ?, lng = ?, current_location = COALESCE(?, current_location) WHERE id = ?`
    ).run(lat, lng, locationLabel || null, helperId);
  }

  const matrix = await computeHelperPickupMatrix([{ helperId, lat, lng }], booking.pickup_lat, booking.pickup_lng);
  const est = matrix.get(helperId);
  const distKm = est ? est.distanceKm : haversineKm(lat, lng, booking.pickup_lat, booking.pickup_lng);
  const etaMinutes = est ? est.etaMinutes : Math.max(1, Math.round(distKm * 2.5 + 1));

  db.prepare(`UPDATE helper_assignments SET distance_km = ?, eta_minutes = ? WHERE id = ?`).run(
    distKm,
    etaMinutes,
    booking.assignment.id
  );

  const targets = [booking.passenger_user_id, req.auth!.userId];
  broadcastEvent('helper:location', {
    bookingId,
    helperId,
    lat,
    lng,
    distanceKm: distKm,
    etaMinutes,
    locationLabel: locationLabel || booking.assignment.helper_location,
  }, targets);
  broadcastBookingScoped('booking:updated', bookingId);
  const updated = formatBookingForViewer(getFullBooking(bookingId), 'HELPER');
  res.json({ booking: updated });
});

// ---------- HELPER DASHBOARD ACTIONS ----------

apiRouter.post('/helper/heartbeat', requireAuth, requireRole('HELPER'), (req: AuthenticatedRequest, res: Response) => {
  const { gpsLat, gpsLng, permissionGranted = false } = req.body as {
    gpsLat?: number;
    gpsLng?: number;
    permissionGranted?: boolean;
  };

  const prev = db
    .prepare('SELECT id, is_online, is_available FROM helpers WHERE user_id = ?')
    .get(req.auth!.userId) as { id: number; is_online: number; is_available: number } | undefined;

  if (!prev) {
    res.status(404).json({ error: 'Helper profile not found.' });
    return;
  }

  const hasValidGps =
    permissionGranted === true &&
    typeof gpsLat === 'number' &&
    typeof gpsLng === 'number' &&
    Number.isFinite(gpsLat) &&
    Number.isFinite(gpsLng);

  if (hasValidGps) {
    db.prepare(
      `UPDATE helpers
       SET is_online = 1, last_active_at = datetime('now'),
           gps_lat = ?, gps_lng = ?, gps_updated_at = datetime('now'),
           lat = ?, lng = ?
       WHERE user_id = ?`
    ).run(gpsLat, gpsLng, gpsLat, gpsLng, req.auth!.userId);
  } else {
    db.prepare(
      `UPDATE helpers SET is_online = 1, last_active_at = datetime('now') WHERE user_id = ?`
    ).run(req.auth!.userId);
  }

  if (prev.is_online === 0 || hasValidGps) {
    broadcastEvent('helpers:updated', { reason: 'heartbeat', helperId: prev.id });
  }

  res.json({
    ok: true,
    isOnline: true,
    isAvailable: prev.is_available === 1,
    hasLiveGps: hasValidGps,
  });
});

apiRouter.patch('/helper/availability', requireAuth, requireRole('HELPER'), (req: AuthenticatedRequest, res: Response) => {
  const { isAvailable, gpsLat, gpsLng, permissionGranted = false } = req.body as {
    isAvailable?: boolean;
    gpsLat?: number;
    gpsLng?: number;
    permissionGranted?: boolean;
  };
  if (typeof isAvailable !== 'boolean') {
    res.status(400).json({ error: 'Availability status must be a boolean.' });
    return;
  }

  const hasValidGps =
    permissionGranted === true && isValidLatLng(gpsLat, gpsLng);

  if (hasValidGps) {
    db.prepare(
      `UPDATE helpers
       SET is_available = ?, is_online = 1, last_active_at = datetime('now'),
           gps_lat = ?, gps_lng = ?, gps_updated_at = datetime('now'),
           lat = ?, lng = ?
       WHERE user_id = ?`
    ).run(isAvailable ? 1 : 0, gpsLat, gpsLng, gpsLat, gpsLng, req.auth!.userId);
  } else {
    db.prepare(
      `UPDATE helpers SET is_available = ?, is_online = 1, last_active_at = datetime('now') WHERE user_id = ?`
    ).run(isAvailable ? 1 : 0, req.auth!.userId);
  }

  broadcastEvent('helpers:updated', {
    reason: 'availability_changed',
    helperUserId: req.auth!.userId,
    isAvailable,
  });
  res.json({ user: getUserProfile(req.auth!.userId) });
});

apiRouter.post('/helper/assignments/:assignmentId/respond', requireAuth, requireRole('HELPER'), async (req: AuthenticatedRequest, res: Response) => {
  const assignmentId = Number(req.params.assignmentId);
  const { action } = req.body as { action: 'ACCEPT' | 'REJECT' };
  if (action !== 'ACCEPT' && action !== 'REJECT') {
    res.status(400).json({ error: 'Action must be ACCEPT or REJECT.' });
    return;
  }

  const helper = db.prepare('SELECT id, user_id, current_booking_id FROM helpers WHERE user_id = ?').get(req.auth!.userId) as
    | { id: number; user_id: number; current_booking_id: number | null }
    | undefined;
  const assignment = db.prepare('SELECT * FROM helper_assignments WHERE id = ?').get(assignmentId) as
    | {
        id: number;
        booking_id: number;
        helper_id: number;
        assignment_type: 'AUTO' | 'MANUAL';
        status: string;
        expires_at: string | null;
      }
    | undefined;

  if (!helper || !assignment) {
    res.status(404).json({ error: 'Assignment not found.' });
    return;
  }
  if (assignment.helper_id !== helper.id) {
    res.status(403).json({ error: 'Only the selected helper can accept or reject this request.' });
    return;
  }
  if (assignment.status !== 'PENDING') {
    res.status(409).json({ error: `This assignment has already been marked ${assignment.status}.` });
    return;
  }

  // Enforce expiration check before accepting or rejecting
  if (assignment.expires_at) {
    const expiredRow = db
      .prepare(`SELECT CASE WHEN ? <= datetime('now') THEN 1 ELSE 0 END as is_expired`)
      .get(assignment.expires_at) as { is_expired: number };
    if (expiredRow?.is_expired === 1) {
      db.prepare(`UPDATE helper_assignments SET status = 'EXPIRED', responded_at = datetime('now') WHERE id = ? AND status = 'PENDING'`).run(assignment.id);
      await autoReassignOrSearchBooking(assignment.booking_id, 'EXPIRED', helper.user_id);
      res.status(409).json({ error: 'This booking request has expired and was passed to the next available helper.' });
      return;
    }
  }

  const booking = getFullBooking(assignment.booking_id) as Record<string, any> | null;
  if (!booking || booking.status === 'Booking Cancelled' || booking.status === 'Assistance Completed') {
    res.status(409).json({ error: 'This booking is no longer active.' });
    return;
  }

  if (action === 'ACCEPT') {
    try {
      db.transaction(() => {
        // Guard against simultaneous acceptance by another helper for the same booking
        const alreadyAcceptedForBooking = db
          .prepare(`SELECT id FROM helper_assignments WHERE booking_id = ? AND id != ? AND status = 'ACCEPTED'`)
          .get(assignment.booking_id, assignmentId);
        if (alreadyAcceptedForBooking) {
          const dupErr = new Error('Another helper has already accepted this booking.') as Error & { statusCode?: number };
          dupErr.statusCode = 409;
          throw dupErr;
        }

        const conflict = db
          .prepare(
            `SELECT ha.id FROM helper_assignments ha
             JOIN bookings b ON b.id = ha.booking_id
             WHERE ha.helper_id = ? AND ha.id != ? AND ha.status = 'ACCEPTED'
               AND b.status NOT IN ('Assistance Completed', 'Booking Cancelled')`
          )
          .get(helper.id, assignmentId);
        if (conflict || (helper.current_booking_id !== null && helper.current_booking_id !== assignment.booking_id)) {
          const err = new Error('You already have an active accepted booking. Complete it before accepting another.') as Error & { statusCode?: number };
          err.statusCode = 409;
          throw err;
        }

        const updateRes = db
          .prepare(`UPDATE helper_assignments SET status = 'ACCEPTED', responded_at = datetime('now') WHERE id = ? AND status = 'PENDING'`)
          .run(assignmentId);
        if (updateRes.changes === 0) {
          const raceErr = new Error('This booking request is no longer pending.') as Error & { statusCode?: number };
          raceErr.statusCode = 409;
          throw raceErr;
        }

        db.prepare(`UPDATE helper_assignments SET status = 'CANCELLED', responded_at = datetime('now') WHERE booking_id = ? AND id != ? AND status = 'PENDING'`).run(
          assignment.booking_id,
          assignmentId
        );
        db.prepare(`UPDATE bookings SET status = 'Helper Accepted', assigned_helper_id = ?, helper_accepted_at = COALESCE(helper_accepted_at, datetime('now')), last_assignment_outcome = 'NONE', updated_at = datetime('now') WHERE id = ?`).run(
          helper.id,
          assignment.booking_id
        );
        db.prepare(`UPDATE helpers SET current_booking_id = ?, is_online = 1, last_active_at = datetime('now') WHERE id = ?`).run(
          assignment.booking_id,
          helper.id
        );
      })();
    } catch (err: any) {
      res.status(err?.statusCode || 500).json({ error: err?.message || 'Unable to accept booking.' });
      return;
    }

    createNotification(
      booking.passenger_user_id,
      booking.id,
      'HELPER_ACCEPTED',
      `Your booking has been accepted!`,
      `${booking.assignment.helper_name} accepted ${booking.booking_code} and will head to ${booking.pickup_location}.`
    );

    broadcastBookingScoped('booking:updated', assignment.booking_id);
    broadcastEvent('helpers:updated', { reason: 'booking_accepted', bookingId: assignment.booking_id });
    const updated = formatBookingForViewer(getFullBooking(assignment.booking_id), 'HELPER');
    res.json({ booking: updated });
    return;
  }

  // REJECT: mark rejected and immediately auto-assign next eligible helper (or set Searching for Helper)
  db.transaction(() => {
    db.prepare(`UPDATE helper_assignments SET status = 'REJECTED', responded_at = datetime('now') WHERE id = ?`).run(assignmentId);
    db.prepare(`UPDATE helpers SET current_booking_id = NULL WHERE id = ? AND current_booking_id = ?`).run(
      helper.id,
      assignment.booking_id
    );
  })();

  const result = await autoReassignOrSearchBooking(assignment.booking_id, 'REJECTED', helper.user_id);
  res.json(result);
});

// ---------- OTP & QR HANDOVER VERIFICATION ----------

apiRouter.get('/bookings/:id/qr', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const full = getFullBooking(bookingId) as Record<string, any> | null;
  if (!full) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }
  if (
    (req.auth!.role === 'PASSENGER' && full.passenger_user_id !== req.auth!.userId) ||
    (req.auth!.role === 'HELPER' && full.assignment?.helper_user_id !== req.auth!.userId)
  ) {
    res.status(403).json({ error: 'Not authorized to access this booking QR code.' });
    return;
  }

  const otpRow = db.prepare('SELECT otp_code, qr_token, is_verified FROM otp_verification WHERE booking_id = ?').get(bookingId) as
    | { otp_code: string; qr_token: string; is_verified: number }
    | undefined;

  if (!otpRow) {
    res.status(404).json({ error: 'OTP record not found.' });
    return;
  }

  const qrDataUrl = await QRCode.toDataURL(
    JSON.stringify({ bookingId, qrToken: otpRow.qr_token, otpCode: otpRow.otp_code }),
    { width: 220, margin: 1, color: { dark: '#123B67', light: '#FFFFFF' } }
  );

  res.json({ qrDataUrl, qrToken: otpRow.qr_token, otpCode: otpRow.otp_code, isVerified: otpRow.is_verified === 1 });
});

apiRouter.post('/bookings/:id/verify-handover', requireAuth, requireRole('HELPER'), (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const { otpCode, qrToken } = req.body as { otpCode?: string; qrToken?: string };

  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }
  if (!booking.assignment || booking.assignment.helper_user_id !== req.auth!.userId) {
    res.status(403).json({ error: 'Only the assigned helper can verify handover and complete this booking.' });
    return;
  }

  const otpRow = db.prepare('SELECT * FROM otp_verification WHERE booking_id = ?').get(bookingId) as
    | { id: number; otp_code: string; qr_token: string; is_verified: number; attempts: number }
    | undefined;

  if (!otpRow) {
    res.status(404).json({ error: 'Handover verification record missing.' });
    return;
  }

  if (otpRow.is_verified === 1) {
    res.status(409).json({ error: 'Handover OTP/QR has already been verified for this booking.' });
    return;
  }

  let normalizedQr = (qrToken || '').trim();
  if (normalizedQr.startsWith('{')) {
    try {
      const parsed = JSON.parse(normalizedQr) as { qrToken?: string };
      if (parsed.qrToken) normalizedQr = parsed.qrToken;
    } catch {
      // keep raw
    }
  }

  const matchesOtp = Boolean(otpCode && otpCode.trim() === otpRow.otp_code);
  const matchesQr = Boolean(normalizedQr && normalizedQr === otpRow.qr_token);

  if (!matchesOtp && !matchesQr) {
    db.prepare('UPDATE otp_verification SET attempts = attempts + 1 WHERE id = ?').run(otpRow.id);
    res.status(400).json({ error: 'Invalid OTP or QR token. Verification failed.' });
    return;
  }

  const helper = db.prepare('SELECT id FROM helpers WHERE user_id = ?').get(req.auth!.userId) as { id: number } | undefined;

  db.transaction(() => {
    db.prepare(
      `UPDATE otp_verification SET is_verified = 1, verified_at = datetime('now'), verified_by_helper_id = ? WHERE id = ?`
    ).run(helper?.id || booking.assignment?.helper_id || null, otpRow.id);

    db.prepare(`UPDATE bookings SET status = 'Assistance Completed', updated_at = datetime('now') WHERE id = ?`).run(bookingId);

    if (booking.assignment) {
      db.prepare(`UPDATE helper_assignments SET status = 'COMPLETED' WHERE id = ?`).run(booking.assignment.id);
      db.prepare(`UPDATE helpers SET completed_jobs = completed_jobs + 1, current_booking_id = NULL WHERE id = ?`).run(
        booking.assignment.helper_id
      );
    }

    db.prepare(
      `UPDATE payments SET status = 'PAID_SIMULATED', paid_at = COALESCE(paid_at, datetime('now')) WHERE booking_id = ?`
    ).run(bookingId);
  })();

  createNotification(
    booking.passenger_user_id,
    bookingId,
    'OTP_VERIFIED',
    `Handover Verified: ${booking.booking_code}`,
    'Secure OTP/QR handover confirmed. Assistance marked completed.'
  );

  broadcastBookingScoped('booking:updated', bookingId);
  broadcastEvent('helpers:updated', { reason: 'booking_completed', bookingId });
  const updated = formatBookingForViewer(getFullBooking(bookingId), 'HELPER');
  res.json({ booking: updated, message: 'Secure handover verified and booking completed.' });
});

// ---------- PAYMENTS & REVIEWS ----------

apiRouter.post('/bookings/:id/pay', requireAuth, requireRole('PASSENGER'), (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const { method = 'UPI', upiId = 'passenger@upi' } = req.body;
  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }
  if (booking.passenger_user_id !== req.auth!.userId) {
    res.status(403).json({ error: 'You can only submit payment for your own bookings.' });
    return;
  }

  const txRef = `${method}-SIM-${crypto.randomInt(100000, 999999)}`;
  db.prepare(
    `UPDATE payments SET method = ?, upi_id = ?, transaction_ref = ?, status = 'PAID_SIMULATED', paid_at = datetime('now') WHERE booking_id = ?`
  ).run(method, upiId, txRef, bookingId);

  createNotification(
    booking.passenger_user_id,
    bookingId,
    'PAYMENT_CONFIRMED',
    `Payment Recorded: ₹${booking.estimated_fare}`,
    `Simulated ${method} transaction ${txRef} confirmed for ${booking.booking_code}.`
  );

  broadcastBookingScoped('booking:updated', bookingId);
  const updated = formatBookingForViewer(getFullBooking(bookingId), 'PASSENGER');
  res.json({ booking: updated });
});

apiRouter.post('/bookings/:id/review', requireAuth, requireRole('PASSENGER'), (req: AuthenticatedRequest, res: Response) => {
  const bookingId = Number(req.params.id);
  const { rating, comment = '' } = req.body;
  const numericRating = Number(rating);
  if (!numericRating || numericRating < 1 || numericRating > 5) {
    res.status(400).json({ error: 'Rating must be between 1 and 5.' });
    return;
  }

  const booking = getFullBooking(bookingId) as Record<string, any> | null;
  if (!booking || !booking.assignment || booking.status !== 'Assistance Completed') {
    res.status(404).json({ error: 'Completed booking with assigned helper not found.' });
    return;
  }
  if (booking.passenger_user_id !== req.auth!.userId) {
    res.status(403).json({ error: 'You can only review your own bookings.' });
    return;
  }

  const existing = db.prepare('SELECT id FROM reviews WHERE booking_id = ?').get(bookingId);
  if (existing) {
    res.status(409).json({ error: 'You have already submitted a review for this booking.' });
    return;
  }

  db.transaction(() => {
    db.prepare(
      `INSERT INTO reviews (booking_id, passenger_id, helper_id, rating, comment) VALUES (?, ?, ?, ?, ?)`
    ).run(bookingId, booking.passenger_id, booking.assignment.helper_id, numericRating, comment);

    const stats = db
      .prepare('SELECT AVG(rating) as avg_rating, COUNT(*) as cnt FROM reviews WHERE helper_id = ?')
      .get(booking.assignment.helper_id) as { avg_rating: number; cnt: number };

    db.prepare('UPDATE helpers SET rating = ?, total_reviews = ? WHERE id = ?').run(
      Number((stats.avg_rating || numericRating).toFixed(2)),
      stats.cnt,
      booking.assignment.helper_id
    );
  })();

  broadcastBookingScoped('booking:updated', bookingId);
  broadcastEvent('helpers:updated', { reason: 'review_added', bookingId });
  const updated = formatBookingForViewer(getFullBooking(bookingId), 'PASSENGER');
  res.status(201).json({ booking: updated });
});

apiRouter.get('/helper/reviews', requireAuth, requireRole('HELPER'), (req: AuthenticatedRequest, res: Response) => {
  const reviews = db
    .prepare(
      `SELECT r.*, b.booking_code, b.passenger_name, b.travel_type
       FROM reviews r
       JOIN helpers h ON h.id = r.helper_id
       JOIN bookings b ON b.id = r.booking_id
       WHERE h.user_id = ?
       ORDER BY r.id DESC`
    )
    .all(req.auth!.userId);
  res.json({ reviews });
});

// ---------- NOTIFICATIONS & SUPPORT ----------

apiRouter.get('/notifications', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const notifications = db
    .prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 40')
    .all(req.auth!.userId);
  res.json({ notifications });
});

apiRouter.patch('/notifications/read-all', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.auth!.userId);
  res.json({ ok: true });
});

apiRouter.post('/support', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { bookingId = null, category = 'General Assistance', subject, description } = req.body;
  if (!subject || !description) {
    res.status(400).json({ error: 'Subject and description are required.' });
    return;
  }
  const result = db
    .prepare(
      `INSERT INTO support_requests (user_id, booking_id, category, subject, description) VALUES (?, ?, ?, ?, ?)`
    )
    .run(req.auth!.userId, bookingId ? Number(bookingId) : null, category, subject, description);

  const ticket = db.prepare('SELECT * FROM support_requests WHERE id = ?').get(result.lastInsertRowid);
  res.status(201).json({ ticket });
});

apiRouter.post('/contact/public', (req, res) => {
  const { name, email, subject, message } = req.body;
  if (!name || !email || !message) {
    res.status(400).json({ error: 'Name, email, and message are required.' });
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS public_contact_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      subject TEXT,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.prepare(
    `INSERT INTO public_contact_messages (name, email, subject, message) VALUES (?, ?, ?, ?)`
  ).run(String(name).trim(), String(email).trim(), subject ? String(subject).trim() : null, String(message).trim());
  res.status(201).json({ message: 'Thank you! Our automated support desk received your message.' });
});

apiRouter.get('/support', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const tickets = db
    .prepare('SELECT * FROM support_requests WHERE user_id = ? ORDER BY id DESC')
    .all(req.auth!.userId);
  res.json({ tickets });
});

// ---------- AUTOMATED SAFETY REPORTING & BLOCKING ----------

apiRouter.post('/reports', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const { bookingId, reason, details = '', blockUser = true } = req.body as {
    bookingId?: number;
    reason?: string;
    details?: string;
    blockUser?: boolean;
  };

  if (!bookingId || !reason || !String(reason).trim()) {
    res.status(400).json({ error: 'Booking ID and report reason are required.' });
    return;
  }

  const booking = getFullBooking(Number(bookingId)) as Record<string, any> | null;
  if (!booking) {
    res.status(404).json({ error: 'Booking not found.' });
    return;
  }

  const reporterId = req.auth!.userId;
  let reportedUserId: number | null = null;
  if (req.auth!.role === 'PASSENGER' && booking.passenger_user_id === reporterId) {
    reportedUserId = booking.assignment?.helper_user_id || null;
  } else if (req.auth!.role === 'HELPER' && booking.assignment?.helper_user_id === reporterId) {
    reportedUserId = booking.passenger_user_id || null;
  }

  if (!reportedUserId) {
    res.status(403).json({ error: 'You can only report a participant from your own assigned booking.' });
    return;
  }

  let autoBlocked = false;
  db.transaction(() => {
    db.prepare(
      `INSERT INTO account_reports (reporter_user_id, reported_user_id, booking_id, reason, details, action_taken)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(reporterId, reportedUserId, Number(bookingId), String(reason).trim(), String(details || '').trim(), blockUser ? 'BLOCKED_FOR_REPORTER' : 'LOGGED');

    if (blockUser) {
      db.prepare(
        `INSERT OR IGNORE INTO user_blocks (blocker_user_id, blocked_user_id) VALUES (?, ?)`
      ).run(reporterId, reportedUserId);
    }

    const reportCount = (
      db
        .prepare(`SELECT COUNT(DISTINCT reporter_user_id) as cnt FROM account_reports WHERE reported_user_id = ?`)
        .get(reportedUserId) as { cnt: number }
    ).cnt;

    if (reportCount >= 3) {
      autoBlocked = true;
      db.prepare(`UPDATE users SET account_status = 'BLOCKED' WHERE id = ?`).run(reportedUserId);
      db.prepare(`UPDATE helpers SET verified_status = 'BLOCKED', is_available = 0 WHERE user_id = ?`).run(reportedUserId);
    }
  })();

  res.status(201).json({
    ok: true,
    blocked: Boolean(blockUser),
    autoBlocked,
    message: blockUser
      ? 'Report recorded and this user has been blocked from matching with your account.'
      : 'Safety report recorded.',
  });
});
