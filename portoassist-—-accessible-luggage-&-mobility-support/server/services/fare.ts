import { db } from '../db.ts';

export type TravelType = 'Airport' | 'Railway Station' | 'Bus Station';
export type LuggageType = 'Small' | 'Medium' | 'Large';

export interface PricingConfig {
  baseBookingCharge: number;
  distanceRatePerKm: number;
  includedBags: number;
  extraBagCharge: number;
  stopCharge: number;
  freeWaitingMinutes: number;
  waitingRatePerMinute: number;
  helperBasePayment: number;
  helperMinimumPayment: number;
  helperDistanceRatePerKm: number;
  helperIncludedBags: number;
  helperExtraBagPayment: number;
  helperStopPayment: number;
  requestExpirationSeconds: number;
  cancellationPolicyEnabled: boolean;
  cancellationAfterAcceptMultiplier: number;
  cancellationAfterTravelMultiplier: number;
  cancellationLegalMaxCap: number | null;
  cancellationPolicyVersion: string;
  cancellationPolicySummary: string;
}

export const DEFAULT_PRICING_CONFIG: PricingConfig = {
  baseBookingCharge: 20,
  distanceRatePerKm: 5,
  includedBags: 2,
  extraBagCharge: 5,
  stopCharge: 10,
  freeWaitingMinutes: 10,
  waitingRatePerMinute: 2,
  helperBasePayment: 25,
  helperMinimumPayment: 25,
  helperDistanceRatePerKm: 3.5,
  helperIncludedBags: 2,
  helperExtraBagPayment: 4,
  helperStopPayment: 5,
  requestExpirationSeconds: 90,
  cancellationPolicyEnabled: true,
  cancellationAfterAcceptMultiplier: 2,
  cancellationAfterTravelMultiplier: 2,
  cancellationLegalMaxCap: null,
  cancellationPolicyVersion: 'v1.0',
  cancellationPolicySummary:
    'Free cancellation (₹0) before a helper accepts your request. Cancelling after helper acceptance or once the helper is on the way incurs a 2× agreed booking fare cancellation fee (subject to applicable legal caps).',
};

export function roundCurrency(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number((Math.round((value + Number.EPSILON) * 100) / 100).toFixed(2));
}

export function normalizeLuggageType(raw?: unknown): LuggageType {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'small') return 'Small';
  if (val === 'large') return 'Large';
  return 'Medium';
}

function envNum(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function envNullablePositiveNum(name: string, fallback: number | null): number | null {
  const raw = process.env[name];
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return fallback !== null && Number.isFinite(fallback) && fallback > 0 ? fallback : null;
}

export function getPricingConfig(): PricingConfig {
  try {
    const row = db.prepare('SELECT * FROM pricing_config WHERE id = 1').get() as
      | Record<string, any>
      | undefined;
    if (row) {
      const afterAcceptMult = envNum(
        'CANCELLATION_AFTER_ACCEPT_MULTIPLIER',
        row.cancellation_after_accept_multiplier ?? DEFAULT_PRICING_CONFIG.cancellationAfterAcceptMultiplier
      );
      const afterTravelMult = envNum(
        'CANCELLATION_AFTER_TRAVEL_MULTIPLIER',
        row.cancellation_after_travel_multiplier ?? DEFAULT_PRICING_CONFIG.cancellationAfterTravelMultiplier
      );
      const legalCap = envNullablePositiveNum(
        'CANCELLATION_LEGAL_MAX_CAP',
        row.cancellation_legal_max_cap ?? DEFAULT_PRICING_CONFIG.cancellationLegalMaxCap
      );
      const policyEnabled =
        row.cancellation_policy_enabled === undefined
          ? DEFAULT_PRICING_CONFIG.cancellationPolicyEnabled
          : Boolean(Number(row.cancellation_policy_enabled));
      const policyVersion = String(
        row.cancellation_policy_version || DEFAULT_PRICING_CONFIG.cancellationPolicyVersion
      );
      return {
        baseBookingCharge: envNum('PRICING_BASE_BOOKING_CHARGE', row.base_booking_charge ?? DEFAULT_PRICING_CONFIG.baseBookingCharge),
        distanceRatePerKm: envNum('PRICING_DISTANCE_RATE_PER_KM', row.distance_rate_per_km ?? DEFAULT_PRICING_CONFIG.distanceRatePerKm),
        includedBags: Math.floor(envNum('PRICING_INCLUDED_BAGS', row.included_bags ?? DEFAULT_PRICING_CONFIG.includedBags)),
        extraBagCharge: envNum('PRICING_EXTRA_BAG_CHARGE', row.extra_bag_charge ?? DEFAULT_PRICING_CONFIG.extraBagCharge),
        stopCharge: envNum('PRICING_STOP_CHARGE', row.stop_charge ?? DEFAULT_PRICING_CONFIG.stopCharge),
        freeWaitingMinutes: Math.floor(envNum('PRICING_FREE_WAITING_MINUTES', row.free_waiting_minutes ?? DEFAULT_PRICING_CONFIG.freeWaitingMinutes)),
        waitingRatePerMinute: envNum('PRICING_WAITING_RATE_PER_MINUTE', row.waiting_rate_per_minute ?? DEFAULT_PRICING_CONFIG.waitingRatePerMinute),
        helperBasePayment: envNum('PRICING_HELPER_BASE_PAYMENT', row.helper_base_payment ?? DEFAULT_PRICING_CONFIG.helperBasePayment),
        helperMinimumPayment: envNum('PRICING_HELPER_MINIMUM_PAYMENT', row.helper_minimum_payment ?? DEFAULT_PRICING_CONFIG.helperMinimumPayment),
        helperDistanceRatePerKm: envNum('PRICING_HELPER_DISTANCE_RATE_PER_KM', row.helper_distance_rate_per_km ?? DEFAULT_PRICING_CONFIG.helperDistanceRatePerKm),
        helperIncludedBags: Math.floor(envNum('PRICING_HELPER_INCLUDED_BAGS', row.helper_included_bags ?? DEFAULT_PRICING_CONFIG.helperIncludedBags)),
        helperExtraBagPayment: envNum('PRICING_HELPER_EXTRA_BAG_PAYMENT', row.helper_extra_bag_payment ?? DEFAULT_PRICING_CONFIG.helperExtraBagPayment),
        helperStopPayment: envNum('PRICING_HELPER_STOP_PAYMENT', row.helper_stop_payment ?? DEFAULT_PRICING_CONFIG.helperStopPayment),
        requestExpirationSeconds: Math.max(
          15,
          Math.floor(envNum('REQUEST_EXPIRATION_SECONDS', row.request_expiration_seconds ?? DEFAULT_PRICING_CONFIG.requestExpirationSeconds))
        ),
        cancellationPolicyEnabled: policyEnabled,
        cancellationAfterAcceptMultiplier: afterAcceptMult,
        cancellationAfterTravelMultiplier: afterTravelMult,
        cancellationLegalMaxCap: legalCap,
        cancellationPolicyVersion: policyVersion,
        cancellationPolicySummary: `Free cancellation (₹0) before a helper accepts your request. Cancelling after helper acceptance (${afterAcceptMult}× agreed fare) or once the helper is on the way/arrived (${afterTravelMult}× agreed fare) incurs a cancellation fee${legalCap ? ` (capped at ₹${legalCap})` : ''}.`,
      };
    }
  } catch {
    // fallback if DB not yet initialized
  }
  return {
    ...DEFAULT_PRICING_CONFIG,
    requestExpirationSeconds: Math.max(
      15,
      Math.floor(envNum('REQUEST_EXPIRATION_SECONDS', DEFAULT_PRICING_CONFIG.requestExpirationSeconds))
    ),
  };
}

export interface FareInput {
  travelType?: TravelType;
  distanceKm: number;
  numBags: number;
  luggageType?: LuggageType | string;
  luggageWeightKg?: number;
  stopsCount?: number;
  waitingMinutes?: number;
  estimatedDurationMin?: number;
  mobilityAssistance?: boolean;
  wheelchairAssistance?: boolean;
}

export interface FareBreakdown {
  baseFare: number;
  distanceCharge: number;
  luggageCharge: number;
  stopCharge: number;
  waitingCharge: number;
  mobilityCharge: number;
  durationCharge: number;
  totalFare: number;
  distanceKm: number;
  estimatedDurationMin: number;
  totalBags: number;
  includedBags: number;
  additionalBags: number;
  luggageType: LuggageType;
  stopsCount: number;
  waitingMinutes: number;
  freeWaitingMinutes: number;
  billableWaitingMinutes: number;
  helperBasePayment: number;
  helperDistancePayment: number;
  helperLuggagePayment: number;
  helperStopPayment: number;
  helperPayment: number;
  rates: PricingConfig;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return roundCurrency(R * c);
}

/**
 * Computes exact transparent passenger fare and helper payout using server-side configurable rates:
 *   Passenger Fare = Base (₹20) + (Distance × ₹5) + (Additional Bags × ₹5) + (Additional Stops × ₹10) + Waiting Charge (₹2/min after 10 free mins)
 *   Helper Payment = max(₹25, ₹25 + (Distance × ₹3.50) + (Additional Bags × ₹4) + (Additional Stops × ₹5))
 * Zero hidden charges are ever added.
 */
export function calculateFare(input: FareInput): FareBreakdown {
  const rates = getPricingConfig();

  const rawDist = Number(input.distanceKm);
  const distanceKm = Number.isFinite(rawDist) && rawDist >= 0 ? roundCurrency(rawDist) : 0;

  const rawBags = Number(input.numBags);
  const totalBags = Number.isFinite(rawBags) && rawBags >= 0 ? Math.floor(rawBags) : 1;
  const additionalBags = Math.max(0, totalBags - rates.includedBags);
  const luggageType = normalizeLuggageType(input.luggageType);

  const rawStops = Number(input.stopsCount ?? 0);
  const stopsCount = Number.isFinite(rawStops) && rawStops > 0 ? Math.floor(rawStops) : 0;

  const rawWait = Number(input.waitingMinutes ?? 0);
  const waitingMinutes = Number.isFinite(rawWait) && rawWait > 0 ? Math.floor(rawWait) : 0;
  const billableWaitingMinutes = Math.max(0, waitingMinutes - rates.freeWaitingMinutes);

  const baseFare = roundCurrency(rates.baseBookingCharge);
  const distanceCharge = roundCurrency(distanceKm * rates.distanceRatePerKm);
  const luggageCharge = roundCurrency(additionalBags * rates.extraBagCharge);
  const stopCharge = roundCurrency(stopsCount * rates.stopCharge);
  const waitingCharge = roundCurrency(billableWaitingMinutes * rates.waitingRatePerMinute);
  const mobilityCharge = 0; // Accessibility options help helper matching with zero hidden surcharges
  const durationCharge = waitingCharge;

  const totalFare = roundCurrency(
    baseFare + distanceCharge + luggageCharge + stopCharge + waitingCharge
  );

  const helperAdditionalBags = Math.max(0, totalBags - rates.helperIncludedBags);
  const helperBasePayment = roundCurrency(rates.helperBasePayment);
  const helperDistancePayment = roundCurrency(distanceKm * rates.helperDistanceRatePerKm);
  const helperLuggagePayment = roundCurrency(helperAdditionalBags * rates.helperExtraBagPayment);
  const helperStopPayment = roundCurrency(stopsCount * rates.helperStopPayment);
  const helperPayment = roundCurrency(
    Math.max(
      rates.helperMinimumPayment,
      helperBasePayment + helperDistancePayment + helperLuggagePayment + helperStopPayment
    )
  );

  const durationMin = Math.max(
    10,
    Math.round(Number(input.estimatedDurationMin) || Math.max(15, distanceKm * 3 + 10))
  );

  return {
    baseFare,
    distanceCharge,
    luggageCharge,
    stopCharge,
    waitingCharge,
    mobilityCharge,
    durationCharge,
    totalFare,
    distanceKm,
    estimatedDurationMin: durationMin,
    totalBags,
    includedBags: rates.includedBags,
    additionalBags,
    luggageType,
    stopsCount,
    waitingMinutes,
    freeWaitingMinutes: rates.freeWaitingMinutes,
    billableWaitingMinutes,
    helperBasePayment,
    helperDistancePayment,
    helperLuggagePayment,
    helperStopPayment,
    helperPayment,
    rates,
  };
}

export type CancellationStage = 'BEFORE_ACCEPT' | 'AFTER_ACCEPT' | 'AFTER_TRAVEL';

export interface CancellationQuote {
  bookingId: number;
  bookingCode: string;
  bookingStatus: string;
  stage: CancellationStage;
  originalFare: number;
  multiplier: number;
  cancellationFee: number;
  refundAmount: number;
  legalMaxCap: number | null;
  chargeStatusPreview: 'WAIVED' | 'DUE' | 'CHARGED';
  policyAccepted: boolean;
  requiresExplicitPaymentConsent: boolean;
  warningTitle: string;
  warningMessage: string;
  policySummary: string;
}

export function calculateCancellationQuote(booking: Record<string, any>): CancellationQuote {
  const rates = getPricingConfig();
  const originalFare = roundCurrency(Number(booking.estimated_fare || 0));
  const assignmentStatus = booking.assignment?.status as string | undefined;
  const bookingStatus = String(booking.status || '');
  const policyAccepted = Boolean(Number(booking.cancellation_policy_accepted));

  let stage: CancellationStage = 'BEFORE_ACCEPT';
  if (
    bookingStatus === 'Helper On the Way' ||
    bookingStatus === 'Helper Arrived' ||
    bookingStatus === 'Assistance Started'
  ) {
    stage = 'AFTER_TRAVEL';
  } else if (bookingStatus === 'Helper Accepted' || assignmentStatus === 'ACCEPTED') {
    stage = 'AFTER_ACCEPT';
  }

  let multiplier = 0;
  if (rates.cancellationPolicyEnabled) {
    if (stage === 'AFTER_ACCEPT') {
      multiplier = rates.cancellationAfterAcceptMultiplier;
    } else if (stage === 'AFTER_TRAVEL') {
      multiplier = rates.cancellationAfterTravelMultiplier;
    }
  }

  let rawFee = roundCurrency(originalFare * multiplier);
  if (rawFee > 0 && rates.cancellationLegalMaxCap !== null && rates.cancellationLegalMaxCap > 0) {
    rawFee = roundCurrency(Math.min(rawFee, rates.cancellationLegalMaxCap));
  }

  const cancellationFee = stage === 'BEFORE_ACCEPT' ? 0 : rawFee;
  const paymentMethod = String(booking.payment_method || 'UPI').toUpperCase();
  const paymentStatus = String(booking.payment?.status || '');
  const refundAmount = cancellationFee === 0 && paymentStatus === 'PAID_SIMULATED' ? originalFare : 0;
  const chargeStatusPreview: 'WAIVED' | 'DUE' | 'CHARGED' =
    cancellationFee === 0 ? 'WAIVED' : paymentMethod === 'CASH' ? 'DUE' : 'CHARGED';

  const requiresExplicitPaymentConsent = cancellationFee > 0 && !policyAccepted;

  let warningTitle = 'Free Cancellation Available';
  let warningMessage =
    'No helper has accepted this request yet. You can cancel right now with ₹0 cancellation fee.';
  if (stage === 'AFTER_ACCEPT') {
    warningTitle = 'Post-Acceptance Cancellation Fee Applies';
    warningMessage = `Your helper has already accepted booking ${booking.booking_code}. Cancelling now incurs a ${multiplier}× cancellation fee of ₹${cancellationFee} (based on agreed fare ₹${originalFare}).`;
  } else if (stage === 'AFTER_TRAVEL') {
    warningTitle = 'Helper Dispatched — Cancellation Fee Applies';
    warningMessage = `Your helper is already on the way or at the pickup location for ${booking.booking_code}. Cancelling now incurs a ${multiplier}× cancellation fee of ₹${cancellationFee} (based on agreed fare ₹${originalFare}).`;
  }

  return {
    bookingId: Number(booking.id),
    bookingCode: String(booking.booking_code || ''),
    bookingStatus,
    stage,
    originalFare,
    multiplier,
    cancellationFee,
    refundAmount,
    legalMaxCap: rates.cancellationLegalMaxCap,
    chargeStatusPreview,
    policyAccepted,
    requiresExplicitPaymentConsent,
    warningTitle,
    warningMessage,
    policySummary: rates.cancellationPolicySummary,
  };
}

