export type Language = 'en' | 'kn' | 'hi';
export type UserRole = 'PASSENGER' | 'HELPER';

export type AppRoute =
  | 'home'
  | 'login'
  | 'register'
  | 'book'
  | 'track'
  | 'passenger-dashboard'
  | 'helper-dashboard';

export type BookingStatus =
  | 'Booking Requested'
  | 'Searching for Helper'
  | 'Helper Assigned'
  | 'Helper Accepted'
  | 'Helper On the Way'
  | 'Helper Arrived'
  | 'Assistance Started'
  | 'Assistance Completed'
  | 'Booking Cancelled';

export interface UserProfile {
  id: number;
  full_name: string;
  email: string;
  phone: string;
  role: UserRole;
  preferred_language: Language;
  account_status?: 'ACTIVE' | 'BLOCKED';
  created_at: string;
  passenger?: {
    id: number;
    user_id: number;
    age: number | null;
    accessibility_requirements: string;
    emergency_contact: string;
  };
  helper?: {
    id: number;
    user_id: number;
    avatar_url: string | null;
    languages_known: string;
    experience_years: number;
    assistance_categories: string;
    current_location: string;
    lat: number;
    lng: number;
    gps_lat?: number | null;
    gps_lng?: number | null;
    gps_updated_at?: string | null;
    max_bags: number;
    max_weight_kg: number;
    is_available: number;
    is_online?: number;
    last_active_at?: string | null;
    current_booking_id?: number | null;
    rating: number;
    total_reviews: number;
    completed_jobs: number;
    verified_status: 'ACTIVE' | 'BLOCKED';
  };
}

export type LuggageType = 'Small' | 'Medium' | 'Large';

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
  availabilityStatus?: 'Available' | 'Busy' | 'Offline';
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
  phone?: string;
  avatarUrl: string | null;
  languagesKnown: string;
  experienceYears: number;
  assistanceCategories: string;
  currentLocation: string;
  lat: number | null;
  lng: number | null;
  hasLiveGps?: boolean;
  maxBags: number;
  maxWeightKg: number;
  isAvailable: boolean;
  rating: number | null;
  totalReviews: number;
  positiveReviews: number;
  completedJobs: number;
  distanceKm: number | null;
  etaMinutes: number | null;
  distanceSource?: 'google_route_matrix' | 'haversine_fallback' | 'unavailable';
  matchScore: number;
  capacityOk: boolean;
  skillMatch: boolean;
}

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
  cancellationPolicyEnabled?: boolean;
  cancellationAfterAcceptMultiplier?: number;
  cancellationAfterTravelMultiplier?: number;
  cancellationLegalMaxCap?: number | null;
  cancellationPolicyVersion?: string;
  cancellationPolicySummary?: string;
}

export interface CancellationQuote {
  bookingId: number;
  bookingCode: string;
  bookingStatus: BookingStatus;
  stage: 'BEFORE_ACCEPT' | 'AFTER_ACCEPT' | 'AFTER_TRAVEL';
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
  rates?: PricingConfig;
}

export interface SelectedLocation {
  formattedAddress: string;
  lat: number;
  lng: number;
  placeId: string;
  verified: boolean;
}

export interface BookingStop {
  id?: number;
  booking_id?: number;
  stop_order: number;
  address: string;
  lat: number;
  lng: number;
  place_id?: string | null;
}

export interface BookingRecord {
  id: number;
  booking_code: string;
  passenger_id: number;
  assigned_helper_id?: number | null;
  passenger_user_id: number;
  passenger_name: string;
  passenger_phone: string;
  passenger_email: string;
  travel_type: 'Airport' | 'Railway Station' | 'Bus Station';
  pickup_location: string;
  pickup_lat: number;
  pickup_lng: number;
  pickup_place_id?: string | null;
  dropoff_location: string;
  dropoff_lat: number;
  dropoff_lng: number;
  dropoff_place_id?: string | null;
  stops?: BookingStop[];
  travel_date: string;
  travel_time: string;
  num_bags: number;
  luggage_type?: LuggageType;
  luggage_weight_kg: number;
  num_passengers: number;
  mobility_assistance: number;
  wheelchair_assistance: number;
  assistance_category?: string | null;
  special_requirements: string;
  preferred_language: string;
  distance_km: number;
  estimated_duration_min: number;
  additional_bags_count?: number;
  stops_count?: number;
  base_fare: number;
  distance_fare: number;
  luggage_fare: number;
  stop_fare?: number;
  waiting_minutes?: number;
  waiting_fare?: number;
  mobility_fare: number;
  extra_fare: number;
  estimated_fare: number;
  helper_payment?: number;
  fare_locked?: number;
  revised_fare?: number | null;
  revised_helper_payment?: number | null;
  revised_fare_status?: 'NONE' | 'PENDING_APPROVAL' | 'APPROVED' | 'DECLINED';
  last_assignment_outcome?: 'NONE' | 'REJECTED' | 'EXPIRED';
  excluded_helper_ids?: number[];
  payment_method: 'UPI' | 'CASH';
  status: BookingStatus;
  helper_accepted_at?: string | null;
  cancelled_at?: string | null;
  cancellation_reason?: string | null;
  cancellation_fee?: number;
  cancellation_policy_accepted?: number;
  cancellation_charge_status?: 'NONE' | 'WAIVED' | 'DUE' | 'CHARGED';
  created_at: string;
  updated_at: string;
  assignment: {
    id: number;
    booking_id: number;
    helper_id: number;
    helper_user_id: number;
    helper_name: string;
    helper_phone: string;
    helper_avatar: string | null;
    helper_rating: number | null;
    helper_total_reviews?: number;
    helper_positive_reviews?: number;
    helper_completed_jobs?: number;
    helper_languages: string;
    helper_categories?: string;
    helper_location: string;
    helper_lat: number | null;
    helper_lng: number | null;
    helper_has_live_gps?: boolean;
    helper_available: number;
    helper_online?: number;
    helper_experience: number;
    assignment_type: 'AUTO' | 'MANUAL';
    match_score: number;
    eta_minutes: number | null;
    distance_km: number | null;
    status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'TIMEOUT' | 'EXPIRED' | 'COMPLETED' | 'CANCELLED';
    expires_at?: string | null;
  } | null;
  payment: {
    id: number;
    booking_id: number;
    amount: number;
    method: 'UPI' | 'CASH';
    upi_id: string | null;
    transaction_ref: string;
    status: 'PENDING' | 'PAID_SIMULATED' | 'CASH_DUE' | 'REFUNDED';
    paid_at: string | null;
  } | null;
  otp: {
    id: number;
    booking_id: number;
    otp_code: string;
    qr_token: string;
    is_verified: number;
    attempts: number;
    verified_at: string | null;
  } | null;
  review: {
    id: number;
    rating: number;
    comment: string;
    created_at: string;
  } | null;
}

export interface NotificationItem {
  id: number;
  user_id: number;
  booking_id: number | null;
  type: string;
  title: string;
  message: string;
  is_read: number;
  created_at: string;
}

export interface SupportTicket {
  id: number;
  user_id: number;
  booking_id: number | null;
  category: string;
  subject: string;
  description: string;
  status: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
  admin_response: string | null;
  created_at: string;
  updated_at: string;
  user_name?: string;
  user_email?: string;
  user_role?: string;
}
