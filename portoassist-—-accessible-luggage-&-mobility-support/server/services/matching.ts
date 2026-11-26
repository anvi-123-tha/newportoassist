import { db } from '../db.ts';
import { computeHelperPickupMatrix, isValidLatLng, type HelperDistanceEstimate } from './maps.ts';

export function getHeartbeatTimeoutSeconds(): number {
  const configured = Number(process.env.HELPER_HEARTBEAT_TIMEOUT_SECONDS);
  if (Number.isFinite(configured) && configured >= 2) {
    return Math.floor(configured);
  }
  return 180;
}

export function getGpsMaxAgeMinutes(): number {
  const configured = Number(process.env.HELPER_GPS_MAX_AGE_MINUTES);
  if (Number.isFinite(configured) && configured >= 5) {
    return Math.floor(configured);
  }
  return 180;
}

export interface MatchCriteria {
  pickupLat: number;
  pickupLng: number;
  numBags: number;
  luggageWeightKg: number;
  mobilityAssistance: boolean;
  wheelchairAssistance: boolean;
  preferredLanguage: string;
  travelDate?: string;
  travelTime?: string;
  estimatedDurationMin?: number;
  excludeHelperIds?: number[];
  passengerUserId?: number;
}

export interface AvailableHelperSummary {
  helperId: number;
  userId: number;
  fullName: string;
  avatarUrl: string | null;
  languagesKnown: string;
  experienceYears: number;
  assistanceCategories: string;
  currentLocation: string;
  gpsLat: number | null;
  gpsLng: number | null;
  hasLiveGps: boolean;
  maxBags: number;
  maxWeightKg: number;
  isAvailable: boolean;
  isOnline: boolean;
  availabilityStatus: 'Available' | 'Busy' | 'Offline';
  rating: number | null;
  totalReviews: number;
  positiveReviews: number;
  completedJobs: number;
  distanceKm: number | null;
  etaMinutes: number | null;
  distanceSource: 'google_route_matrix' | 'haversine_fallback' | 'unavailable';
}

export interface HelperCandidate {
  helperId: number;
  userId: number;
  fullName: string;
  avatarUrl: string | null;
  languagesKnown: string;
  experienceYears: number;
  assistanceCategories: string;
  currentLocation: string;
  lat: number | null;
  lng: number | null;
  hasLiveGps: boolean;
  maxBags: number;
  maxWeightKg: number;
  isAvailable: boolean;
  rating: number | null;
  totalReviews: number;
  positiveReviews: number;
  completedJobs: number;
  distanceKm: number | null;
  etaMinutes: number | null;
  distanceSource: 'google_route_matrix' | 'haversine_fallback' | 'unavailable';
  matchScore: number;
  capacityOk: boolean;
  skillMatch: boolean;
}

interface RawHelperRow {
  helper_id: number;
  user_id: number;
  full_name: string;
  avatar_url: string | null;
  languages_known: string;
  experience_years: number;
  assistance_categories: string;
  current_location: string;
  lat: number;
  lng: number;
  gps_lat: number | null;
  gps_lng: number | null;
  gps_updated_at?: string | null;
  max_bags: number;
  max_weight_kg: number;
  is_available: number;
  is_online: number;
  current_booking_id: number | null;
  rating: number;
  total_reviews: number;
  positive_reviews: number;
  completed_jobs: number;
  verified_status: string;
  last_active_at?: string | null;
  has_active_session?: number;
}

export interface MatchDiagnostics {
  totalRegistered: number;
  onlineAndAvailable: number;
  withValidGps: number;
  notBusy: number;
  skillCapacityMatched: number;
  matchedCount: number;
  reasonCode:
    | 'MATCHED'
    | 'INVALID_COORDS'
    | 'NO_REGISTERED_HELPERS'
    | 'NONE_ONLINE_AVAILABLE'
    | 'NO_VALID_GPS'
    | 'ALL_BUSY'
    | 'SKILL_OR_CAPACITY_MISMATCH'
    | 'ALL_EXCLUDED_OR_BLOCKED';
  reasonMessage: string;
}

const LANGUAGE_MAP: Record<string, string> = {
  en: 'english',
  kn: 'kannada',
  hi: 'hindi',
};

function parseMinutesOfDay(hhmm?: string): number | null {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/**
 * Marks helpers offline if their heartbeat expired or all their login sessions expired/ended.
 * Returns number of helpers transitioned from online -> offline.
 */
export function sweepOfflineHelpers(): number {
  const timeoutSec = getHeartbeatTimeoutSeconds();
  const res = db
    .prepare(
      `
      UPDATE helpers
      SET is_online = 0
      WHERE is_online = 1
        AND (
          last_active_at IS NULL
          OR last_active_at < datetime('now', '-' || ? || ' seconds')
          OR NOT EXISTS (
            SELECT 1 FROM user_sessions s
            WHERE s.user_id = helpers.user_id
              AND s.is_active = 1
              AND s.expires_at > datetime('now')
          )
        )
    `
    )
    .run(timeoutSec);
  return res.changes;
}

function getBlockedUserIds(passengerUserId?: number): Set<number> {
  const blockedUserIds = new Set<number>();
  if (!passengerUserId) return blockedUserIds;
  const blocks = db
    .prepare(
      `SELECT blocker_user_id, blocked_user_id FROM user_blocks WHERE blocker_user_id = ? OR blocked_user_id = ?`
    )
    .all(passengerUserId, passengerUserId) as {
    blocker_user_id: number;
    blocked_user_id: number;
  }[];
  for (const blk of blocks) {
    blockedUserIds.add(
      blk.blocker_user_id === passengerUserId ? blk.blocked_user_id : blk.blocker_user_id
    );
  }
  return blockedUserIds;
}

/**
 * Checks whether a helper already holds an active booking or overlapping time slot.
 */
export function isHelperBusyOrConflicting(
  helperId: number,
  travelDate?: string,
  travelTime?: string,
  estimatedDurationMin = 35
): boolean {
  const helperState = db
    .prepare(`SELECT current_booking_id FROM helpers WHERE id = ?`)
    .get(helperId) as { current_booking_id: number | null } | undefined;

  if (!helperState || helperState.current_booking_id !== null) {
    return true;
  }

  const activeRows = db
    .prepare(
      `
      SELECT b.id, b.travel_date, b.travel_time, b.estimated_duration_min, b.status, ha.status as assignment_status
      FROM helper_assignments ha
      JOIN bookings b ON b.id = ha.booking_id
      WHERE ha.helper_id = ?
        AND ha.status IN ('PENDING', 'ACCEPTED')
        AND b.status NOT IN ('Assistance Completed', 'Booking Cancelled')
    `
    )
    .all(helperId) as Array<{
    id: number;
    travel_date: string;
    travel_time: string;
    estimated_duration_min: number;
    status: string;
    assignment_status: string;
  }>;

  if (activeRows.length === 0) return false;

  const reqStart = parseMinutesOfDay(travelTime);
  if (!travelDate || reqStart === null) {
    return true;
  }
  const reqEnd = reqStart + Math.max(20, estimatedDurationMin) + 15;

  for (const row of activeRows) {
    if (
      row.assignment_status === 'ACCEPTED' ||
      row.status === 'Helper Accepted' ||
      row.status === 'Helper On the Way' ||
      row.status === 'Helper Arrived' ||
      row.status === 'Assistance Started'
    ) {
      return true;
    }

    if (row.travel_date === travelDate) {
      const exStart = parseMinutesOfDay(row.travel_time);
      if (exStart === null) return true;
      const exEnd = exStart + Math.max(20, row.estimated_duration_min || 35) + 15;
      if (reqStart < exEnd && exStart < reqEnd) {
        return true;
      }
    }
  }

  return false;
}

function queryEligibleHelperRows(): RawHelperRow[] {
  sweepOfflineHelpers();
  const timeoutSec = getHeartbeatTimeoutSeconds();

  return db
    .prepare(
      `
      SELECT
        h.id as helper_id,
        h.user_id,
        u.full_name,
        h.avatar_url,
        h.languages_known,
        h.experience_years,
        h.assistance_categories,
        h.current_location,
        h.lat,
        h.lng,
        h.gps_lat,
        h.gps_lng,
        h.gps_updated_at,
        h.max_bags,
        h.max_weight_kg,
        h.is_available,
        h.is_online,
        h.current_booking_id,
        h.rating,
        h.total_reviews,
        (SELECT COUNT(*) FROM reviews r WHERE r.helper_id = h.id AND r.rating >= 4) as positive_reviews,
        h.completed_jobs,
        h.verified_status
      FROM helpers h
      JOIN users u ON u.id = h.user_id
      WHERE u.role = 'HELPER'
        AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'
        AND h.verified_status = 'ACTIVE'
        AND h.is_available = 1
        AND h.is_online = 1
        AND h.current_booking_id IS NULL
        AND h.last_active_at IS NOT NULL
        AND h.last_active_at >= datetime('now', '-' || ? || ' seconds')
        AND EXISTS (
          SELECT 1 FROM user_sessions s
          WHERE s.user_id = u.id
            AND s.is_active = 1
            AND s.expires_at > datetime('now')
        )
      ORDER BY h.rating DESC, h.completed_jobs DESC, h.id ASC
    `
    )
    .all(timeoutSec) as RawHelperRow[];
}

function hasValidGpsCoords(row: RawHelperRow): boolean {
  if (!isValidLatLng(row.gps_lat, row.gps_lng)) {
    return false;
  }
  if (row.gps_updated_at) {
    const iso = row.gps_updated_at.includes('T')
      ? row.gps_updated_at
      : `${row.gps_updated_at.replace(' ', 'T')}Z`;
    const parsedMs = Date.parse(iso);
    if (Number.isFinite(parsedMs)) {
      const maxAgeMs = getGpsMaxAgeMinutes() * 60 * 1000;
      if (Date.now() - parsedMs > maxAgeMs) {
        return false;
      }
    }
  }
  return true;
}

function checkHelperSkillsAndCapacity(
  row: RawHelperRow,
  criteria: MatchCriteria
): { capacityOk: boolean; skillMatch: boolean } {
  const capacityOk =
    row.max_bags >= criteria.numBags && row.max_weight_kg >= criteria.luggageWeightKg;

  const cats = (row.assistance_categories || '').toLowerCase();
  let skillMatch = true;

  if (criteria.wheelchairAssistance && !cats.includes('wheelchair')) {
    skillMatch = false;
  }
  if (
    criteria.mobilityAssistance &&
    !cats.includes('mobility') &&
    !cats.includes('senior') &&
    !cats.includes('wheelchair')
  ) {
    skillMatch = false;
  }

  return { capacityOk, skillMatch };
}

export async function getEligibleAvailableHelpers(options?: {
  passengerLat?: number | null;
  passengerLng?: number | null;
  passengerUserId?: number;
}): Promise<AvailableHelperSummary[]> {
  const rows = queryEligibleHelperRows();
  const blockedUserIds = getBlockedUserIds(options?.passengerUserId);
  const eligible = rows.filter(
    (row) => !blockedUserIds.has(row.user_id) && !isHelperBusyOrConflicting(row.helper_id)
  );

  const hasPassengerGps =
    typeof options?.passengerLat === 'number' &&
    Number.isFinite(options.passengerLat) &&
    typeof options?.passengerLng === 'number' &&
    Number.isFinite(options.passengerLng);

  let matrixMap = new Map<number, HelperDistanceEstimate>();
  if (hasPassengerGps) {
    const gpsHelpers = eligible
      .filter(hasValidGpsCoords)
      .map((r) => ({ helperId: r.helper_id, lat: r.gps_lat as number, lng: r.gps_lng as number }));
    if (gpsHelpers.length > 0) {
      matrixMap = await computeHelperPickupMatrix(
        gpsHelpers,
        options!.passengerLat as number,
        options!.passengerLng as number
      );
    }
  }

  const summaries: AvailableHelperSummary[] = eligible.map((row) => {
    const hasLiveGps = hasValidGpsCoords(row);
    const est = hasPassengerGps && hasLiveGps ? matrixMap.get(row.helper_id) : undefined;

    return {
      helperId: row.helper_id,
      userId: row.user_id,
      fullName: row.full_name,
      avatarUrl: row.avatar_url && row.avatar_url.trim() ? row.avatar_url.trim() : null,
      languagesKnown: row.languages_known,
      experienceYears: row.experience_years,
      assistanceCategories: row.assistance_categories,
      currentLocation: row.current_location,
      // Privacy guard: do not expose raw helper GPS coordinates in directory endpoints
      gpsLat: null,
      gpsLng: null,
      hasLiveGps,
      maxBags: row.max_bags,
      maxWeightKg: row.max_weight_kg,
      isAvailable: true,
      isOnline: true,
      availabilityStatus: 'Available',
      rating: row.total_reviews > 0 ? Number(row.rating.toFixed(2)) : null,
      totalReviews: row.total_reviews,
      positiveReviews: Number(row.positive_reviews || 0),
      completedJobs: row.completed_jobs,
      distanceKm: est ? est.distanceKm : null,
      etaMinutes: est ? est.etaMinutes : null,
      distanceSource: est ? est.source : 'unavailable',
    };
  });

  if (hasPassengerGps) {
    summaries.sort((a, b) => {
      if (a.distanceKm !== null && b.distanceKm !== null) {
        if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
      } else if (a.distanceKm !== null) {
        return -1;
      } else if (b.distanceKm !== null) {
        return 1;
      }
      return (b.rating ?? 0) - (a.rating ?? 0) || b.positiveReviews - a.positiveReviews || b.completedJobs - a.completedJobs;
    });
  }

  return summaries;
}

/**
 * Returns ALL genuine registered active helpers for the Passenger Portal directory
 * ("Available Helpers Near You"), with real status: Available, Busy, or Offline.
 * Never returns fabricated helpers and never exposes raw helper gpsLat/gpsLng coordinates.
 */
export async function getAllRegisteredHelpersDirectory(options?: {
  passengerLat?: number | null;
  passengerLng?: number | null;
  passengerUserId?: number;
}): Promise<AvailableHelperSummary[]> {
  sweepOfflineHelpers();
  const timeoutSec = getHeartbeatTimeoutSeconds();

  const allRows = db
    .prepare(
      `
      SELECT
        h.id as helper_id,
        h.user_id,
        u.full_name,
        h.avatar_url,
        h.languages_known,
        h.experience_years,
        h.assistance_categories,
        h.current_location,
        h.lat,
        h.lng,
        h.gps_lat,
        h.gps_lng,
        h.gps_updated_at,
        h.max_bags,
        h.max_weight_kg,
        h.is_available,
        h.is_online,
        h.current_booking_id,
        h.rating,
        h.total_reviews,
        (SELECT COUNT(*) FROM reviews r WHERE r.helper_id = h.id AND r.rating >= 4) as positive_reviews,
        h.completed_jobs,
        h.verified_status,
        h.last_active_at,
        CASE WHEN h.last_active_at IS NOT NULL
          AND h.last_active_at >= datetime('now', '-' || ? || ' seconds')
          AND EXISTS (
            SELECT 1 FROM user_sessions s
            WHERE s.user_id = u.id
              AND s.is_active = 1
              AND s.expires_at > datetime('now')
          ) THEN 1 ELSE 0 END as has_active_session
      FROM helpers h
      JOIN users u ON u.id = h.user_id
      WHERE u.role = 'HELPER'
        AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE'
        AND h.verified_status = 'ACTIVE'
      ORDER BY h.rating DESC, h.completed_jobs DESC, h.id ASC
    `
    )
    .all(timeoutSec) as RawHelperRow[];

  const blockedUserIds = getBlockedUserIds(options?.passengerUserId);
  const visibleRows = allRows.filter((row) => !blockedUserIds.has(row.user_id));

  const hasPassengerGps =
    typeof options?.passengerLat === 'number' &&
    Number.isFinite(options.passengerLat) &&
    typeof options?.passengerLng === 'number' &&
    Number.isFinite(options.passengerLng);

  const rowStatusMap = new Map<number, 'Available' | 'Busy' | 'Offline'>();
  for (const row of visibleRows) {
    const busy =
      row.current_booking_id !== null || isHelperBusyOrConflicting(row.helper_id);
    const isOnlineNow = row.is_online === 1 && row.has_active_session === 1;
    let status: 'Available' | 'Busy' | 'Offline';
    if (busy) {
      status = 'Busy';
    } else if (isOnlineNow && row.is_available === 1) {
      status = 'Available';
    } else {
      status = 'Offline';
    }
    rowStatusMap.set(row.helper_id, status);
  }

  let matrixMap = new Map<number, HelperDistanceEstimate>();
  if (hasPassengerGps) {
    const gpsHelpers = visibleRows
      .filter((r) => rowStatusMap.get(r.helper_id) === 'Available' && hasValidGpsCoords(r))
      .map((r) => ({ helperId: r.helper_id, lat: r.gps_lat as number, lng: r.gps_lng as number }));
    if (gpsHelpers.length > 0) {
      matrixMap = await computeHelperPickupMatrix(
        gpsHelpers,
        options!.passengerLat as number,
        options!.passengerLng as number
      );
    }
  }

  const statusOrder: Record<'Available' | 'Busy' | 'Offline', number> = {
    Available: 0,
    Busy: 1,
    Offline: 2,
  };

  const summaries: AvailableHelperSummary[] = visibleRows.map((row) => {
    const availabilityStatus = rowStatusMap.get(row.helper_id) || 'Offline';
    const hasLiveGps = hasValidGpsCoords(row);
    const est =
      hasPassengerGps && availabilityStatus === 'Available' && hasLiveGps
        ? matrixMap.get(row.helper_id)
        : undefined;

    return {
      helperId: row.helper_id,
      userId: row.user_id,
      fullName: row.full_name,
      avatarUrl: row.avatar_url && row.avatar_url.trim() ? row.avatar_url.trim() : null,
      languagesKnown: row.languages_known,
      experienceYears: row.experience_years,
      assistanceCategories: row.assistance_categories,
      currentLocation: row.current_location,
      gpsLat: null,
      gpsLng: null,
      hasLiveGps: availabilityStatus === 'Available' ? hasLiveGps : false,
      maxBags: row.max_bags,
      maxWeightKg: row.max_weight_kg,
      isAvailable: availabilityStatus === 'Available',
      isOnline: availabilityStatus !== 'Offline',
      availabilityStatus,
      rating: row.total_reviews > 0 ? Number(row.rating.toFixed(2)) : null,
      totalReviews: row.total_reviews,
      positiveReviews: Number(row.positive_reviews || 0),
      completedJobs: row.completed_jobs,
      distanceKm: est ? est.distanceKm : null,
      etaMinutes: est ? est.etaMinutes : null,
      distanceSource: est ? est.source : 'unavailable',
    };
  });

  summaries.sort((a, b) => {
    const statusDiff = statusOrder[a.availabilityStatus] - statusOrder[b.availabilityStatus];
    if (statusDiff !== 0) return statusDiff;
    if (a.distanceKm !== null && b.distanceKm !== null && a.distanceKm !== b.distanceKm) {
      return a.distanceKm - b.distanceKm;
    }
    if (a.distanceKm !== null && b.distanceKm === null) return -1;
    if (a.distanceKm === null && b.distanceKm !== null) return 1;
    return (b.rating ?? 0) - (a.rating ?? 0) || b.positiveReviews - a.positiveReviews || b.completedJobs - a.completedJobs;
  });

  return summaries;
}

function scoreAndBuildCandidates(
  rows: RawHelperRow[],
  criteria: MatchCriteria,
  matrixMap: Map<number, HelperDistanceEstimate>
): HelperCandidate[] {
  const targetLang =
    LANGUAGE_MAP[criteria.preferredLanguage] || criteria.preferredLanguage.toLowerCase();

  const candidates: HelperCandidate[] = rows
    .filter((row) => hasValidGpsCoords(row) && matrixMap.has(row.helper_id))
    .map((row) => {
      const est = matrixMap.get(row.helper_id)!;
      const distanceKm = est.distanceKm;
      const etaMinutes = est.etaMinutes;
      const { capacityOk, skillMatch } = checkHelperSkillsAndCapacity(row, criteria);

      // Balanced smart ranking (max 100 pts):
      // 1. Proximity (0-55): strong hyperbolic decay with road distance so far helpers cannot win solely on slightly higher rating
      const proximityScore = 55 / (1 + Math.max(0, distanceKm) / 3.0);

      // 2. Bayesian-smoothed genuine average rating (0-25): neutral prior 3.5 when new (0 reviews)
      const priorWeight = 3;
      const priorMean = 3.5;
      const totalReviews = Math.max(0, Number(row.total_reviews || 0));
      const positiveReviews = Math.max(0, Number(row.positive_reviews || 0));
      const avgRating = totalReviews > 0 ? Math.min(5, Math.max(0, row.rating)) : priorMean;
      const effectiveRating =
        totalReviews > 0
          ? (avgRating * totalReviews + priorMean * priorWeight) / (totalReviews + priorWeight)
          : priorMean;
      const ratingScore = (effectiveRating / 5) * 25;

      // 3. Genuine positive passenger reviews (rating >= 4): volume + positive percentage bonus (0-12)
      const positiveRatio = totalReviews > 0 ? positiveReviews / totalReviews : 0;
      const positiveVolumeScore = Math.min(7, Math.log2(1 + positiveReviews) * 2);
      const positiveRatioScore = totalReviews > 0 ? positiveRatio * 5 : 0;
      const positiveScore = positiveVolumeScore + positiveRatioScore;

      // 4. Language & skill readiness (0-8)
      const langScore = row.languages_known.toLowerCase().includes(targetLang) ? 5 : 1;
      const skillBonus = skillMatch && capacityOk ? 3 : 0;

      const matchScore = Number(
        Math.min(99.9, proximityScore + ratingScore + positiveScore + langScore + skillBonus).toFixed(1)
      );

      return {
        helperId: row.helper_id,
        userId: row.user_id,
        fullName: row.full_name,
        avatarUrl: row.avatar_url && row.avatar_url.trim() ? row.avatar_url.trim() : null,
        languagesKnown: row.languages_known,
        experienceYears: row.experience_years,
        assistanceCategories: row.assistance_categories,
        currentLocation: row.current_location,
        lat: row.gps_lat as number,
        lng: row.gps_lng as number,
        hasLiveGps: true,
        maxBags: row.max_bags,
        maxWeightKg: row.max_weight_kg,
        isAvailable: true,
        rating: totalReviews > 0 ? Number(row.rating.toFixed(2)) : null,
        totalReviews,
        positiveReviews,
        completedJobs: row.completed_jobs,
        distanceKm,
        etaMinutes,
        distanceSource: est.source,
        matchScore,
        capacityOk,
        skillMatch,
      };
    });

  // Sort by balanced composite matchScore (proximity + rating + positive reviews + skills),
  // then shortest distance, highest rating, and most positive reviews
  candidates.sort((a, b) => {
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
    if (a.distanceKm !== null && b.distanceKm !== null && a.distanceKm !== b.distanceKm) {
      return a.distanceKm - b.distanceKm;
    }
    if ((b.rating ?? 0) !== (a.rating ?? 0)) return (b.rating ?? 0) - (a.rating ?? 0);
    return b.positiveReviews - a.positiveReviews;
  });

  return candidates;
}

export async function findMatchingHelpersWithDiagnostics(
  criteria: MatchCriteria
): Promise<{ helpers: HelperCandidate[]; diagnostics: MatchDiagnostics }> {
  if (!isValidLatLng(criteria.pickupLat, criteria.pickupLng)) {
    return {
      helpers: [],
      diagnostics: {
        totalRegistered: 0,
        onlineAndAvailable: 0,
        withValidGps: 0,
        notBusy: 0,
        skillCapacityMatched: 0,
        matchedCount: 0,
        reasonCode: 'INVALID_COORDS',
        reasonMessage: 'Please select a valid pickup location on Google Maps to find helpers.',
      },
    };
  }

  const totalRow = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM helpers h JOIN users u ON u.id = h.user_id
       WHERE u.role = 'HELPER' AND COALESCE(u.account_status, 'ACTIVE') = 'ACTIVE' AND h.verified_status = 'ACTIVE'`
    )
    .get() as { cnt: number };
  const totalRegistered = Number(totalRow?.cnt || 0);

  const rows = queryEligibleHelperRows();
  const excluded = new Set(criteria.excludeHelperIds || []);
  const blockedUserIds = getBlockedUserIds(criteria.passengerUserId);

  const unblockedRows = rows.filter((r) => !excluded.has(r.helper_id) && !blockedUserIds.has(r.user_id));
  const gpsRows = unblockedRows.filter((r) => hasValidGpsCoords(r));
  const nonBusyRows = gpsRows.filter(
    (r) =>
      !isHelperBusyOrConflicting(
        r.helper_id,
        criteria.travelDate,
        criteria.travelTime,
        criteria.estimatedDurationMin
      )
  );
  const eligibleRows = nonBusyRows.filter((r) => {
    const { capacityOk, skillMatch } = checkHelperSkillsAndCapacity(r, criteria);
    return capacityOk && skillMatch;
  });

  const buildReason = (matchedCount: number): { code: MatchDiagnostics['reasonCode']; message: string } => {
    if (matchedCount > 0) {
      return {
        code: 'MATCHED',
        message: `${matchedCount} eligible helper${matchedCount === 1 ? '' : 's'} matched near pickup.`,
      };
    }
    if (totalRegistered === 0) {
      return {
        code: 'NO_REGISTERED_HELPERS',
        message: 'No registered active helpers are currently on PortoAssist.',
      };
    }
    if (rows.length === 0) {
      return {
        code: 'NONE_ONLINE_AVAILABLE',
        message: 'All registered helpers are currently offline or set to Unavailable.',
      };
    }
    if (unblockedRows.length === 0) {
      return {
        code: 'ALL_EXCLUDED_OR_BLOCKED',
        message: 'No additional unrejected helpers are available for this booking right now.',
      };
    }
    if (gpsRows.length === 0) {
      return {
        code: 'NO_VALID_GPS',
        message: 'Online helpers have not shared a valid live GPS location yet.',
      };
    }
    if (nonBusyRows.length === 0) {
      return {
        code: 'ALL_BUSY',
        message: 'All nearby available helpers are currently assigned to other bookings.',
      };
    }
    return {
      code: 'SKILL_OR_CAPACITY_MISMATCH',
      message: 'Online helpers do not match the selected assistance type or luggage capacity.',
    };
  };

  if (eligibleRows.length === 0) {
    const reason = buildReason(0);
    return {
      helpers: [],
      diagnostics: {
        totalRegistered,
        onlineAndAvailable: rows.length,
        withValidGps: gpsRows.length,
        notBusy: nonBusyRows.length,
        skillCapacityMatched: 0,
        matchedCount: 0,
        reasonCode: reason.code,
        reasonMessage: reason.message,
      },
    };
  }

  const gpsOrigins = eligibleRows.map((r) => ({
    helperId: r.helper_id,
    lat: r.gps_lat as number,
    lng: r.gps_lng as number,
  }));

  const matrixMap = await computeHelperPickupMatrix(
    gpsOrigins,
    criteria.pickupLat,
    criteria.pickupLng
  );

  const candidates = scoreAndBuildCandidates(eligibleRows, criteria, matrixMap);
  const reason = buildReason(candidates.length);
  return {
    helpers: candidates,
    diagnostics: {
      totalRegistered,
      onlineAndAvailable: rows.length,
      withValidGps: gpsRows.length,
      notBusy: nonBusyRows.length,
      skillCapacityMatched: eligibleRows.length,
      matchedCount: candidates.length,
      reasonCode: reason.code,
      reasonMessage: reason.message,
    },
  };
}

export async function findMatchingHelpers(criteria: MatchCriteria): Promise<HelperCandidate[]> {
  const { helpers } = await findMatchingHelpersWithDiagnostics(criteria);
  return helpers;
}
