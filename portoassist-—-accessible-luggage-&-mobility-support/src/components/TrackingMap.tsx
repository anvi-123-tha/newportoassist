/// <reference types="@types/google.maps" />
import React, { useEffect, useRef, useState } from 'react';
import {
  APIProvider,
  AdvancedMarker,
  InfoWindow,
  Map as GoogleMap,
  Pin,
  useAdvancedMarkerRef,
  useMap,
  useMapsLibrary,
} from '@vis.gl/react-google-maps';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  MapPin,
  Navigation,
  RefreshCw,
  ShieldCheck,
  Star,
  XCircle,
} from 'lucide-react';
import { apiRequest } from '../api';
import { resolveGoogleMapsConfig, type GoogleMapsConfig } from '../config/googleMaps';
import { I18N } from '../i18n';
import type { BookingRecord, BookingStatus, Language } from '../types';

interface TrackingMapProps {
  booking: BookingRecord;
  language: Language;
  showOtpPanel?: boolean;
  onRetryMatch?: () => void;
  onRequestCancel?: (booking: BookingRecord) => void;
  onApproveFareRevision?: (bookingId: number, approve: boolean) => void;
}

const LIVE_TRACKING_STATUSES = new Set<BookingStatus>([
  'Helper Accepted',
  'Helper On the Way',
  'Helper Arrived',
  'Assistance Started',
]);

function isQuotaError(err: unknown): boolean {
  const text = String((err as { message?: string; status?: string })?.message || err || '');
  return (
    text.includes('429') ||
    text.includes('RESOURCE_EXHAUSTED') ||
    text.includes('OVER_QUERY_LIMIT') ||
    text.includes('OverQuota')
  );
}

interface ProgressStageDef {
  id: string;
  label: string;
}

const PROGRESS_STAGES: ProgressStageDef[] = [
  { id: 'Booking Requested', label: 'Booking Confirmed' },
  { id: 'Searching for Helper', label: 'Finding Your Helper' },
  { id: 'Helper Assigned', label: 'Helper Assigned' },
  { id: 'Helper Accepted', label: 'Helper Accepted' },
  { id: 'Helper On the Way', label: 'Helper On The Way' },
  { id: 'Helper Arrived', label: 'Helper Arrived' },
  { id: 'Assistance Started', label: 'Assistance In Progress' },
  { id: 'Assistance Completed', label: 'Booking Completed' },
];

function getStageIndex(status: BookingStatus): number {
  const idx = PROGRESS_STAGES.findIndex((s) => s.id === status);
  return idx >= 0 ? idx : 0;
}

const TrackingStopMarker: React.FC<{
  stopOrder: number;
  address: string;
  lat: number;
  lng: number;
  isOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
}> = ({ stopOrder, address, lat, lng, isOpen, onOpen, onClose }) => {
  const [markerRef, marker] = useAdvancedMarkerRef();
  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={{ lat, lng }}
        title={`Stop ${stopOrder}: ${address}`}
        onClick={onOpen}
      >
        <Pin
          background="#D97706"
          borderColor="#78350F"
          glyphColor="#FFFFFF"
          glyphText={`S${stopOrder}`}
          scale={1.05}
        />
      </AdvancedMarker>
      {isOpen && marker && (
        <InfoWindow anchor={marker} maxWidth={230} onCloseClick={onClose}>
          <div className="text-xs space-y-1 p-0.5">
            <p className="font-bold text-amber-800">Stop {stopOrder}</p>
            <p className="text-slate-700">{address}</p>
          </div>
        </InfoWindow>
      )}
    </>
  );
};

interface LiveTrackingGoogleMapProps {
  booking: BookingRecord;
  helperLat: number | null;
  helperLng: number | null;
  showHelperLiveLocation: boolean;
}

const LiveTrackingGoogleMap: React.FC<LiveTrackingGoogleMapProps> = ({
  booking,
  helperLat,
  helperLng,
  showHelperLiveLocation,
}) => {
  const map = useMap();
  const routesLib = useMapsLibrary('routes');
  const polylinesRef = useRef<google.maps.Polyline[]>([]);

  const [pickupMarkerRef, pickupMarker] = useAdvancedMarkerRef();
  const [dropoffMarkerRef, dropoffMarker] = useAdvancedMarkerRef();
  const [helperMarkerRef, helperMarker] = useAdvancedMarkerRef();
  const [openInfo, setOpenInfo] = useState<'pickup' | 'dropoff' | 'helper' | number | null>(null);

  const stops = booking.stops || [];
  const stopsSig = stops.map((s) => `${s.stop_order}:${s.lat},${s.lng}`).join('|');

  // Fit bounds when coordinates update
  useEffect(() => {
    if (!map) return;
    const pts: google.maps.LatLngLiteral[] = [
      { lat: booking.pickup_lat, lng: booking.pickup_lng },
      ...stops.map((s) => ({ lat: s.lat, lng: s.lng })),
      { lat: booking.dropoff_lat, lng: booking.dropoff_lng },
    ];
    if (showHelperLiveLocation && helperLat !== null && helperLng !== null) {
      pts.push({ lat: helperLat, lng: helperLng });
    }
    const bounds = new google.maps.LatLngBounds();
    pts.forEach((pt) => bounds.extend(pt));
    map.fitBounds(bounds, { top: 44, right: 44, bottom: 44, left: 44 });
  }, [
    map,
    booking.id,
    booking.pickup_lat,
    booking.pickup_lng,
    booking.dropoff_lat,
    booking.dropoff_lng,
    stopsSig,
    showHelperLiveLocation,
    helperLat,
    helperLng,
  ]);

  // Draw route polylines (Journey path + Helper live approach path when accepted)
  useEffect(() => {
    polylinesRef.current.forEach((p) => p.setMap(null));
    polylinesRef.current = [];
    if (!map) return;

    let cancelled = false;
    const created: google.maps.Polyline[] = [];

    const drawRouteSegment = async (
      origin: google.maps.LatLngLiteral,
      destination: google.maps.LatLngLiteral,
      intermediates: google.maps.LatLngLiteral[],
      strokeColor: string,
      strokeOpacity: number,
      strokeWeight: number,
      dashed: boolean
    ) => {
      const drawFallback = () => {
        if (cancelled) return;
        const path = [origin, ...intermediates, destination];
        const poly = new google.maps.Polyline({
          path,
          geodesic: true,
          strokeColor,
          strokeOpacity: dashed ? 0 : strokeOpacity,
          strokeWeight,
          icons: dashed
            ? [
                {
                  icon: { path: 'M 0,-1 0,1', strokeOpacity: 1, scale: 3, strokeColor },
                  offset: '0',
                  repeat: '14px',
                },
              ]
            : undefined,
          map,
        });
        created.push(poly);
      };

      if (!routesLib) {
        drawFallback();
        return;
      }

      try {
        const RouteCtor = routesLib.Route as any;
        const travelMode = routesLib.TravelMode?.DRIVING ?? ('DRIVING' as any);
        const request: any = {
          origin,
          destination,
          travelMode,
          fields: ['path'],
        };
        if (intermediates.length > 0) {
          request.intermediates = intermediates.map((loc) => ({ location: loc }));
        }

        let response: { routes?: any[] } | null = null;
        if (typeof RouteCtor?.computeRoutes === 'function') {
          response = await RouteCtor.computeRoutes(request);
        } else if (typeof RouteCtor === 'function') {
          const service = new RouteCtor();
          response = await service.computeRoutes(request);
        }

        if (cancelled) return;
        const primaryRoute = response?.routes?.[0];
        if (primaryRoute && typeof primaryRoute.createPolylines === 'function') {
          const lines: google.maps.Polyline[] = primaryRoute.createPolylines();
          lines.forEach((poly) => {
            poly.setOptions({ strokeColor, strokeOpacity, strokeWeight });
            poly.setMap(map);
            created.push(poly);
          });
        } else if (Array.isArray(primaryRoute?.path) && primaryRoute.path.length > 0) {
          const poly = new google.maps.Polyline({
            path: primaryRoute.path,
            geodesic: true,
            strokeColor,
            strokeOpacity,
            strokeWeight,
            map,
          });
          created.push(poly);
        } else {
          drawFallback();
        }
      } catch (err) {
        if (isQuotaError(err)) {
          window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
        }
        drawFallback();
      }
    };

    const run = async () => {
      await drawRouteSegment(
        { lat: booking.pickup_lat, lng: booking.pickup_lng },
        { lat: booking.dropoff_lat, lng: booking.dropoff_lng },
        stops.map((s) => ({ lat: s.lat, lng: s.lng })),
        '#123B67',
        0.85,
        4.5,
        false
      );

      if (showHelperLiveLocation && helperLat !== null && helperLng !== null) {
        await drawRouteSegment(
          { lat: helperLat, lng: helperLng },
          { lat: booking.pickup_lat, lng: booking.pickup_lng },
          [],
          '#16A6A1',
          0.95,
          4,
          true
        );
      }

      if (!cancelled) {
        polylinesRef.current = created;
      } else {
        created.forEach((p) => p.setMap(null));
      }
    };

    void run();

    return () => {
      cancelled = true;
      created.forEach((p) => p.setMap(null));
      polylinesRef.current.forEach((p) => p.setMap(null));
      polylinesRef.current = [];
    };
  }, [
    map,
    routesLib,
    booking.id,
    booking.pickup_lat,
    booking.pickup_lng,
    booking.dropoff_lat,
    booking.dropoff_lng,
    stopsSig,
    showHelperLiveLocation,
    helperLat,
    helperLng,
  ]);

  return (
    <GoogleMap
      mapId="DEMO_MAP_ID"
      defaultCenter={{ lat: booking.pickup_lat, lng: booking.pickup_lng }}
      defaultZoom={15}
      gestureHandling="greedy"
      streetViewControl={false}
      mapTypeControl={false}
      internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
      className="w-full h-full"
    >
      <AdvancedMarker
        ref={pickupMarkerRef}
        position={{ lat: booking.pickup_lat, lng: booking.pickup_lng }}
        title={`Pickup: ${booking.pickup_location}`}
        onClick={() => setOpenInfo('pickup')}
      >
        <Pin
          background="#16A34A"
          borderColor="#14532D"
          glyphColor="#FFFFFF"
          glyphText="P"
          scale={1.15}
        />
      </AdvancedMarker>
      {openInfo === 'pickup' && pickupMarker && (
        <InfoWindow anchor={pickupMarker} maxWidth={240} onCloseClick={() => setOpenInfo(null)}>
          <div className="text-xs space-y-1 p-0.5">
            <p className="font-bold text-emerald-800">Pickup Location</p>
            <p className="text-slate-700">{booking.pickup_location}</p>
          </div>
        </InfoWindow>
      )}

      {stops.map((s) => (
        <TrackingStopMarker
          key={s.id ?? s.stop_order}
          stopOrder={s.stop_order}
          address={s.address}
          lat={s.lat}
          lng={s.lng}
          isOpen={openInfo === s.stop_order}
          onOpen={() => setOpenInfo(s.stop_order)}
          onClose={() => setOpenInfo(null)}
        />
      ))}

      <AdvancedMarker
        ref={dropoffMarkerRef}
        position={{ lat: booking.dropoff_lat, lng: booking.dropoff_lng }}
        title={`Drop-off: ${booking.dropoff_location}`}
        onClick={() => setOpenInfo('dropoff')}
      >
        <Pin
          background="#DC2626"
          borderColor="#7F1D1D"
          glyphColor="#FFFFFF"
          glyphText="D"
          scale={1.15}
        />
      </AdvancedMarker>
      {openInfo === 'dropoff' && dropoffMarker && (
        <InfoWindow anchor={dropoffMarker} maxWidth={240} onCloseClick={() => setOpenInfo(null)}>
          <div className="text-xs space-y-1 p-0.5">
            <p className="font-bold text-red-800">Destination Location</p>
            <p className="text-slate-700">{booking.dropoff_location}</p>
          </div>
        </InfoWindow>
      )}

      {showHelperLiveLocation && helperLat !== null && helperLng !== null && booking.assignment && (
        <>
          <AdvancedMarker
            ref={helperMarkerRef}
            position={{ lat: helperLat, lng: helperLng }}
            title={`Helper: ${booking.assignment.helper_name}`}
            onClick={() => setOpenInfo('helper')}
          >
            <Pin
              background="#16A6A1"
              borderColor="#0F766E"
              glyphColor="#FFFFFF"
              glyphText="H"
              scale={1.25}
            />
          </AdvancedMarker>
          {openInfo === 'helper' && helperMarker && (
            <InfoWindow anchor={helperMarker} maxWidth={240} onCloseClick={() => setOpenInfo(null)}>
              <div className="text-xs space-y-1 p-0.5">
                <p className="font-bold text-[#123B67]">
                  Helper: {booking.assignment.helper_name}
                </p>
                <p className="text-slate-700">
                  {booking.assignment.distance_km !== null && booking.assignment.distance_km !== undefined
                    ? `${booking.assignment.distance_km} km from pickup`
                    : 'Live GPS active'}
                  {booking.assignment.eta_minutes !== null && booking.assignment.eta_minutes !== undefined
                    ? ` · ETA ${booking.assignment.eta_minutes} min`
                    : ''}
                </p>
              </div>
            </InfoWindow>
          )}
        </>
      )}
    </GoogleMap>
  );
};

export const TrackingMap: React.FC<TrackingMapProps> = ({
  booking,
  language,
  showOtpPanel = true,
  onRetryMatch,
  onRequestCancel,
  onApproveFareRevision,
}) => {
  const [mapsConfig, setMapsConfig] = useState<GoogleMapsConfig | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const t = I18N[language];

  useEffect(() => {
    let active = true;
    resolveGoogleMapsConfig().then((cfg) => {
      if (active) setMapsConfig(cfg);
    });
    return () => {
      active = false;
    };
  }, []);

  // Fetch backend-generated QR code for this booking
  useEffect(() => {
    let active = true;
    if (!showOtpPanel || !booking.id) return;
    apiRequest<{ qrDataUrl: string }>(`/api/bookings/${booking.id}/qr`)
      .then((res) => {
        if (active) setQrDataUrl(res.qrDataUrl);
      })
      .catch(() => {
        // ignore if unauthorized
      });
    return () => {
      active = false;
    };
  }, [booking.id, showOtpPanel]);

  const helperLat =
    booking.assignment &&
    typeof booking.assignment.helper_lat === 'number' &&
    Number.isFinite(booking.assignment.helper_lat)
      ? booking.assignment.helper_lat
      : null;
  const helperLng =
    booking.assignment &&
    typeof booking.assignment.helper_lng === 'number' &&
    Number.isFinite(booking.assignment.helper_lng)
      ? booking.assignment.helper_lng
      : null;

  // Strict privacy gate: live helper coordinates are shown ONLY after helper accepts & while active
  const canShowHelperLiveLocation = Boolean(
    booking.assignment &&
      booking.assignment.status === 'ACCEPTED' &&
      LIVE_TRACKING_STATUSES.has(booking.status) &&
      helperLat !== null &&
      helperLng !== null
  );

  const currentStageIndex = getStageIndex(booking.status);
  const isCancelled = booking.status === 'Booking Cancelled';
  const isFinalized = isCancelled || booking.status === 'Assistance Completed';

  const assignmentEtaText =
    booking.assignment?.eta_minutes !== null && booking.assignment?.eta_minutes !== undefined
      ? `ETA ${booking.assignment.eta_minutes} minutes`
      : 'ETA unavailable';
  const assignmentDistText =
    booking.assignment?.distance_km !== null && booking.assignment?.distance_km !== undefined
      ? `${booking.assignment.distance_km} km from pickup`
      : 'Location unavailable';

  const ratingDisplay =
    booking.assignment &&
    booking.assignment.helper_rating !== null &&
    (booking.assignment.helper_total_reviews ?? 1) > 0
      ? `${Number(booking.assignment.helper_rating).toFixed(1)}/5 (${
          booking.assignment.helper_total_reviews ?? 0
        } reviews · ${booking.assignment.helper_positive_reviews ?? 0} positive)`
      : 'New Helper – No ratings yet';

  return (
    <div className="space-y-6">
      {/* 8-Stage Status Timeline */}
      <div className="pa-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs font-mono text-[#526174]">{booking.booking_code}</p>
            <h3 className="font-display text-lg font-bold text-[#0B2545]">
              {t.statuses[booking.status] || booking.status}
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {booking.assignment && !isCancelled && (
              <div className="flex flex-wrap items-center gap-4 text-sm">
                <span className="inline-flex items-center gap-1.5 text-slate-700 font-medium tabular-nums">
                  <Clock className="w-4 h-4 text-[#16A6A1]" />
                  {assignmentEtaText}
                </span>
                <span className="inline-flex items-center gap-1.5 text-slate-700 font-medium tabular-nums">
                  <Navigation className="w-4 h-4 text-[#123B67]" />
                  {assignmentDistText}
                </span>
              </div>
            )}
            {showOtpPanel && !isFinalized && onRequestCancel && booking.assignment && (
              <button
                type="button"
                onClick={() => onRequestCancel(booking)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 text-red-700 hover:bg-red-50 text-xs font-semibold transition-colors"
              >
                <XCircle className="w-3.5 h-3.5" />
                Cancel Booking
              </button>
            )}
          </div>
        </div>

        {/* Live Lifecycle Callout Banners */}
        {!isFinalized && booking.assignment?.status === 'PENDING' && (
          <div className="p-3.5 rounded-lg bg-[#EAF4FF] border border-blue-200 text-sm text-[#123B67] font-semibold">
            Your Helper Has Been Selected! {booking.assignment.helper_name} has been matched — Status: Waiting for confirmation. Live GPS tracking starts as soon as the helper accepts.
          </div>
        )}
        {!isFinalized && booking.status === 'Helper Accepted' && (
          <div className="p-3.5 rounded-lg bg-emerald-50 border border-emerald-200 text-sm text-emerald-900 font-semibold flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>
              Your booking has been accepted! {booking.assignment?.helper_name} is assigned and preparing for pickup.
            </span>
          </div>
        )}
        {!isFinalized && booking.status === 'Helper On the Way' && (
          <div className="p-3.5 rounded-lg bg-teal-50 border border-teal-200 text-sm text-teal-950 font-semibold flex items-center gap-2">
            <Navigation className="w-4 h-4 text-[#16A6A1] shrink-0" />
            <span>
              {booking.assignment?.helper_name || 'Your helper'} is on the way to your pickup location.
            </span>
          </div>
        )}
        {!isFinalized && booking.status === 'Helper Arrived' && (
          <div className="p-4 rounded-lg bg-emerald-50 border-2 border-emerald-400 text-sm text-emerald-950 font-bold flex items-center gap-2.5">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
            <div>
              <p className="text-base leading-tight">Helper Arrived</p>
              <p className="text-xs font-medium text-emerald-900 mt-0.5">
                Helper has arrived at your pickup location. Meet your helper and verify your handover OTP when ready.
              </p>
            </div>
          </div>
        )}

        {/* No Helpers Available Right Now Card */}
        {!isFinalized && !booking.assignment && (
          <div className="p-5 rounded-xl bg-amber-50 border border-amber-300 space-y-3">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <h4 className="font-display font-bold text-base text-amber-950">
                  No Helpers Available Right Now
                </h4>
                <p className="text-xs sm:text-sm text-amber-900 leading-relaxed">
                  Sorry, we couldn&apos;t find an available helper for your journey. You can cancel your assistance request or try again later.
                </p>
              </div>
            </div>
            {(onRetryMatch || onRequestCancel) && (
              <div className="flex flex-wrap gap-2.5 pl-7">
                {onRequestCancel && (
                  <button
                    type="button"
                    onClick={() => onRequestCancel(booking)}
                    className="px-4 py-2 rounded-lg border border-red-300 bg-white hover:bg-red-50 text-red-700 text-xs font-bold tracking-wide uppercase transition-colors"
                  >
                    CANCEL ASSISTANCE
                  </button>
                )}
                {onRetryMatch && (
                  <button
                    type="button"
                    onClick={onRetryMatch}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#123B67] hover:bg-[#0B2545] text-white text-xs font-bold tracking-wide uppercase transition-colors"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    TRY AGAIN
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {/* Passenger-Approved Fare Revision Prompt */}
        {showOtpPanel &&
          booking.revised_fare_status === 'PENDING_APPROVAL' &&
          booking.revised_fare !== null &&
          booking.revised_fare !== undefined && (
            <div className="p-4 rounded-xl bg-amber-50 border border-amber-300 flex flex-wrap items-center justify-between gap-3">
              <div className="text-sm text-amber-950">
                <p className="font-bold">Fare Revision Requested</p>
                <p className="text-xs mt-0.5">
                  Current locked fare: <strong>₹{booking.estimated_fare.toFixed(2)}</strong> → Proposed updated fare:{' '}
                  <strong>₹{Number(booking.revised_fare).toFixed(2)}</strong>. Requires your approval before taking effect.
                </p>
              </div>
              {onApproveFareRevision && (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => onApproveFareRevision(booking.id, true)}
                    className="px-3.5 py-1.5 rounded-lg bg-[#16A6A1] hover:bg-[#11827E] text-white text-xs font-semibold"
                  >
                    Approve ₹{Number(booking.revised_fare).toFixed(2)}
                  </button>
                  <button
                    type="button"
                    onClick={() => onApproveFareRevision(booking.id, false)}
                    className="px-3.5 py-1.5 rounded-lg bg-white border border-slate-300 text-slate-700 text-xs font-semibold"
                  >
                    Decline
                  </button>
                </div>
              )}
            </div>
          )}

        {isCancelled ? (
          <div className="p-4 rounded-lg bg-red-50 border border-red-200 text-sm text-red-900 space-y-1">
            <p className="font-bold">Booking Cancelled</p>
            <p className="text-xs">
              Reason: <strong>{booking.cancellation_reason || 'Cancelled by passenger'}</strong>
              {' · '}Cancellation Fee:{' '}
              <strong className="font-mono tabular-nums">
                ₹{Number(booking.cancellation_fee || 0).toFixed(2)}
              </strong>
              {booking.cancellation_charge_status && booking.cancellation_charge_status !== 'NONE'
                ? ` (${booking.cancellation_charge_status})`
                : ''}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2">
            {PROGRESS_STAGES.map((stage, idx) => {
              const reached = currentStageIndex >= idx;
              const isCurrent = currentStageIndex === idx;
              return (
                <div
                  key={stage.id}
                  className={`p-2.5 rounded-lg border text-xs transition-colors ${
                    isCurrent
                      ? 'border-[#16A6A1] bg-[#EAF4FF] text-[#123B67] font-semibold'
                      : reached
                      ? 'border-teal-200 bg-teal-50/60 text-teal-900 font-medium'
                      : 'border-slate-200 bg-slate-50 text-slate-500'
                  }`}
                >
                  <span className="block font-mono text-[11px] mb-0.5 tabular-nums">
                    0{idx + 1}
                  </span>
                  {stage.label}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Live Google Maps Tracking + Helper Details + OTP/QR Side Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">
        <div className="lg:col-span-2 pa-card overflow-hidden flex flex-col">
          <div className="px-4 py-3 border-b border-slate-200/80 flex flex-wrap items-center justify-between gap-3 text-xs text-[#526174]">
            <span className="font-semibold text-[#0B2545] inline-flex items-center gap-1.5">
              <MapPin className="w-4 h-4 text-[#16A6A1]" />
              Live Google Maps Route &amp; Helper Tracking
            </span>
            <div className="flex flex-wrap items-center gap-4">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-600 inline-block" />
                Pickup
              </span>
              {booking.stops && booking.stops.length > 0 && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-amber-600 inline-block" />
                  Stops ({booking.stops.length})
                </span>
              )}
              {canShowHelperLiveLocation && (
                <span className="inline-flex items-center gap-1.5 font-semibold text-[#11827E]">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#16A6A1] inline-block" />
                  Helper (Live)
                </span>
              )}
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-red-600 inline-block" />
                Drop-off
              </span>
            </div>
          </div>

          <div className="w-full h-[340px] lg:h-[390px] bg-slate-100 relative">
            {mapsConfig?.configured && mapsConfig.apiKey ? (
              <APIProvider apiKey={mapsConfig.apiKey}>
                <LiveTrackingGoogleMap
                  booking={booking}
                  helperLat={helperLat}
                  helperLng={helperLng}
                  showHelperLiveLocation={canShowHelperLiveLocation}
                />
              </APIProvider>
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center space-y-2 bg-[#F5F8FC]">
                <MapPin className="w-8 h-8 text-[#123B67]" />
                <p className="font-display font-bold text-sm text-[#0B2545]">
                  {mapsConfig === null
                    ? 'Loading Google Maps Live Tracking...'
                    : 'Google Maps API Key Not Configured'}
                </p>
                <p className="text-xs text-[#526174] max-w-md">
                  {canShowHelperLiveLocation && helperLat !== null && helperLng !== null
                    ? `Helper live GPS position: ${helperLat.toFixed(5)}, ${helperLng.toFixed(5)} (${assignmentDistText} · ${assignmentEtaText})`
                    : `Route: ${booking.pickup_location} → ${booking.dropoff_location} (${booking.distance_km} km)`}
                </p>
              </div>
            )}
          </div>

          <div className="px-4 py-3 border-t border-slate-200 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <div>
              <span className="text-slate-500 block">Pickup Point</span>
              <span className="font-medium text-slate-900">{booking.pickup_location}</span>
            </div>
            <div>
              <span className="text-slate-500 block">Drop-off Point</span>
              <span className="font-medium text-slate-900">{booking.dropoff_location}</span>
            </div>
            {booking.stops && booking.stops.length > 0 && (
              <div className="sm:col-span-2 pt-2 border-t border-slate-100 space-y-1">
                <span className="text-slate-500 block">Intermediate Stops</span>
                <div className="flex flex-wrap gap-2">
                  {booking.stops.map((stop) => (
                    <span
                      key={stop.id ?? stop.stop_order}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-50 border border-amber-200 text-amber-900 font-medium"
                    >
                      <strong>Stop {stop.stop_order}:</strong> {stop.address}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Helper & Secure Handover OTP/QR Card */}
        <div className="pa-card p-5 flex flex-col justify-between space-y-5">
          {booking.assignment ? (
            <div className="flex items-start gap-3 pb-4 border-b border-slate-200">
              {booking.assignment.helper_avatar ? (
                <img
                  src={booking.assignment.helper_avatar}
                  alt={booking.assignment.helper_name}
                  referrerPolicy="no-referrer"
                  className="w-14 h-14 rounded-lg object-cover border border-slate-200 shrink-0"
                />
              ) : (
                <div className="w-14 h-14 rounded-lg bg-[#EAF4FF] text-[#123B67] font-display font-bold text-xl flex items-center justify-center shrink-0">
                  {booking.assignment.helper_name.charAt(0).toUpperCase()}
                </div>
              )}
              <div className="min-w-0">
                <p className="text-xs font-semibold text-[#16A6A1]">
                  {booking.assignment.status === 'PENDING'
                    ? 'Auto-Selected Helper · Waiting for confirmation'
                    : isFinalized
                    ? 'Assigned Helper (Trip Finalized)'
                    : 'Assigned Helper · Live Tracking Active'}
                </p>
                <h4 className="font-display font-bold text-[#123B67] truncate">
                  {booking.assignment.helper_name}
                </h4>
                <p className="text-xs text-slate-600 mt-0.5 tabular-nums flex items-center gap-1 flex-wrap">
                  {booking.assignment.helper_rating !== null &&
                    (booking.assignment.helper_total_reviews ?? 1) > 0 && (
                      <Star className="w-3.5 h-3.5 text-amber-500 fill-current shrink-0" />
                    )}
                  <span>{ratingDisplay}</span>
                </p>
                <p className="text-xs font-medium text-[#123B67] mt-0.5 tabular-nums">
                  {assignmentDistText} · {assignmentEtaText}
                </p>
                <p className="text-xs text-slate-500 mt-0.5 truncate">
                  {booking.assignment.helper_languages} · {booking.assignment.helper_experience} yrs exp
                </p>
                <p className="text-xs font-mono text-[#123B67] mt-1">
                  {booking.assignment.helper_phone}
                  {booking.assignment.status === 'PENDING' ? ' (revealed after acceptance)' : ''}
                </p>
              </div>
            </div>
          ) : (
            <div className="pb-4 border-b border-slate-200 space-y-3">
              <p className="text-sm font-semibold text-[#123B67]">
                {isCancelled ? 'Assistance Request Cancelled' : 'No Helpers Available Right Now'}
              </p>
              <p className="text-xs text-slate-700 leading-relaxed">
                {isCancelled
                  ? 'This booking has been cancelled.'
                  : "Sorry, we couldn't find an available helper for your journey. You can cancel your assistance request or try again later."}
              </p>

              {!isFinalized && (
                <div className="flex flex-wrap gap-2">
                  {onRequestCancel && (
                    <button
                      type="button"
                      onClick={() => onRequestCancel(booking)}
                      className="px-3 py-2 rounded-lg border border-red-300 bg-white hover:bg-red-50 text-red-700 text-xs font-bold uppercase"
                    >
                      CANCEL ASSISTANCE
                    </button>
                  )}
                  {onRetryMatch && (
                    <button
                      type="button"
                      onClick={onRetryMatch}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#123B67] hover:bg-[#0B2545] text-white text-xs font-bold uppercase"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      TRY AGAIN
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {showOtpPanel && booking.otp && !isCancelled && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-[#123B67]">
                <ShieldCheck className="w-5 h-5 text-[#16A6A1]" />
                <h4 className="font-display font-bold text-sm">Secure Handover OTP / QR</h4>
              </div>
              <p className="text-xs text-slate-600">
                Share this OTP or QR code with your helper only when your luggage handover is complete.
              </p>

              <div className="bg-[#EAF4FF] border border-blue-200 rounded-lg p-3 text-center">
                <span className="text-[11px] font-medium text-slate-600 block">Handover OTP</span>
                <span className="font-mono text-2xl font-bold tracking-[0.2em] text-[#123B67] tabular-nums">
                  {booking.otp.otp_code}
                </span>
                <span className="block text-[11px] mt-1 font-medium text-[#11827E]">
                  {booking.otp.is_verified ? 'Verified & Completed' : 'Awaiting Helper Verification'}
                </span>
              </div>

              {qrDataUrl && (
                <div className="flex flex-col items-center pt-1">
                  <img
                    src={qrDataUrl}
                    alt={`Handover QR code for ${booking.booking_code}`}
                    className="w-36 h-36 border border-slate-200 rounded-lg p-1 bg-white"
                  />
                  <span className="text-[11px] font-mono text-slate-500 mt-1">
                    {booking.otp.qr_token}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
