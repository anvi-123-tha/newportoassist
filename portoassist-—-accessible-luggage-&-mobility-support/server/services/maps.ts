import { haversineKm, roundCurrency } from './fare.ts';

export function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001)
  );
}

export function getMapsApiKey(): string {
  return (
    process.env.VITE_GOOGLE_MAPS_API_KEY ||
    process.env.GOOGLE_MAPS_API_KEY ||
    ''
  ).trim();
}

export interface RouteMetricsResult {
  distanceKm: number;
  durationMin: number;
  source: 'google_routes' | 'haversine';
  quotaExceeded?: boolean;
}

export interface HelperOriginInput {
  helperId: number;
  lat: number;
  lng: number;
}

export interface HelperDistanceEstimate {
  helperId: number;
  distanceKm: number;
  etaMinutes: number;
  source: 'google_route_matrix' | 'haversine_fallback';
}

const ROUTE_CACHE_TTL_MS = 10 * 60 * 1000;
const MATRIX_CACHE_TTL_MS = 60 * 1000;

const routeComputeCache = new Map<
  string,
  { expiresAt: number; distanceKm: number; durationMin: number; source: 'google_routes' | 'haversine' }
>();

const matrixPairCache = new Map<
  string,
  { expiresAt: number; distanceKm: number; etaMinutes: number; source: 'google_route_matrix' | 'haversine_fallback' }
>();

/**
 * Computes road distance & travel time along pickup -> optional intermediate stops -> destination
 * using Google Maps Routes API (`computeRoutes`), with Haversine fallback only if Google API is unavailable.
 */
export async function computeBookingRouteMetrics(
  originLat: number,
  originLng: number,
  destLat: number,
  destLng: number,
  stops: Array<{ lat: number; lng: number }> = []
): Promise<RouteMetricsResult> {
  if (!isValidLatLng(originLat, originLng) || !isValidLatLng(destLat, destLng)) {
    throw new Error('Valid pickup and destination coordinates are required to compute route distance.');
  }

  const validStops = stops
    .filter((s) => isValidLatLng(s.lat, s.lng))
    .slice(0, 5)
    .map((s) => ({ lat: Number(s.lat), lng: Number(s.lng) }));

  const stopsKey = validStops.map((s) => `${s.lat.toFixed(4)},${s.lng.toFixed(4)}`).join('|');
  const routeKey = `${originLat.toFixed(4)},${originLng.toFixed(4)}->${stopsKey ? `${stopsKey}->` : ''}${destLat.toFixed(4)},${destLng.toFixed(4)}`;

  const cached = routeComputeCache.get(routeKey);
  if (cached && Date.now() < cached.expiresAt) {
    return {
      distanceKm: cached.distanceKm,
      durationMin: cached.durationMin,
      source: cached.source,
    };
  }

  const waypoints = [
    { lat: originLat, lng: originLng },
    ...validStops,
    { lat: destLat, lng: destLng },
  ];

  let fallbackKm = 0;
  for (let i = 0; i < waypoints.length - 1; i++) {
    fallbackKm += haversineKm(waypoints[i].lat, waypoints[i].lng, waypoints[i + 1].lat, waypoints[i + 1].lng);
  }
  fallbackKm = roundCurrency(fallbackKm);
  const fallbackDurationMin = Math.max(10, Math.round(fallbackKm * 2.5 + 8));

  const apiKey = getMapsApiKey();
  if (!apiKey || apiKey.startsWith('MY_')) {
    return { distanceKm: fallbackKm, durationMin: fallbackDurationMin, source: 'haversine' };
  }

  try {
    const bodyPayload: Record<string, unknown> = {
      origin: { location: { latLng: { latitude: originLat, longitude: originLng } } },
      destination: { location: { latLng: { latitude: destLat, longitude: destLng } } },
      travelMode: 'DRIVE',
    };
    if (validStops.length > 0) {
      bodyPayload.intermediates = validStops.map((s) => ({
        location: { latLng: { latitude: s.lat, longitude: s.lng } },
      }));
    }

    const routeRes = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      signal: AbortSignal.timeout(4000),
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration',
        'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
      },
      body: JSON.stringify(bodyPayload),
    });

    if (routeRes.status === 429) {
      return {
        distanceKm: fallbackKm,
        durationMin: fallbackDurationMin,
        source: 'haversine',
        quotaExceeded: true,
      };
    }

    if (routeRes.ok) {
      const data = (await routeRes.json()) as {
        routes?: Array<{ distanceMeters?: number; duration?: string }>;
      };
      const first = data.routes?.[0];
      if (first) {
        const distKm =
          typeof first.distanceMeters === 'number' && first.distanceMeters >= 0
            ? roundCurrency(first.distanceMeters / 1000)
            : fallbackKm;
        const durationSeconds = first.duration ? Number(first.duration.replace('s', '')) : 0;
        const durationMin =
          Number.isFinite(durationSeconds) && durationSeconds > 0
            ? Math.max(5, Math.round(durationSeconds / 60))
            : fallbackDurationMin;

        if (routeComputeCache.size >= 400) {
          const oldest = routeComputeCache.keys().next().value;
          if (oldest) routeComputeCache.delete(oldest);
        }
        routeComputeCache.set(routeKey, {
          expiresAt: Date.now() + ROUTE_CACHE_TTL_MS,
          distanceKm: distKm,
          durationMin,
          source: 'google_routes',
        });
        return { distanceKm: distKm, durationMin, source: 'google_routes' };
      }
    }
  } catch {
    // Fallback cleanly below if Google Routes API unreachable
  }

  return { distanceKm: fallbackKm, durationMin: fallbackDurationMin, source: 'haversine' };
}

/**
 * Calculates real road distance and ETA from helpers with valid live GPS coordinates
 * to the passenger's pickup location using Google Maps Routes API `computeRouteMatrix`.
 * Helpers without live GPS must NEVER be passed here and instead display "Location unavailable".
 */
export async function computeHelperPickupMatrix(
  helpersWithGps: HelperOriginInput[],
  pickupLat: number,
  pickupLng: number
): Promise<Map<number, HelperDistanceEstimate>> {
  const result = new Map<number, HelperDistanceEstimate>();
  if (
    helpersWithGps.length === 0 ||
    !isValidLatLng(pickupLat, pickupLng)
  ) {
    return result;
  }

  const validOrigins = helpersWithGps.filter((h) => isValidLatLng(h.lat, h.lng));
  if (validOrigins.length === 0) {
    return result;
  }

  const now = Date.now();
  const uncached: HelperOriginInput[] = [];

  for (const h of validOrigins) {
    const key = `${h.lat.toFixed(3)},${h.lng.toFixed(3)}->${pickupLat.toFixed(3)},${pickupLng.toFixed(3)}`;
    const hit = matrixPairCache.get(key);
    if (hit && now < hit.expiresAt) {
      result.set(h.helperId, {
        helperId: h.helperId,
        distanceKm: hit.distanceKm,
        etaMinutes: hit.etaMinutes,
        source: hit.source,
      });
    } else {
      uncached.push(h);
    }
  }

  if (uncached.length === 0) {
    return result;
  }

  const buildFallback = (h: HelperOriginInput): HelperDistanceEstimate => {
    const dist = haversineKm(h.lat, h.lng, pickupLat, pickupLng);
    const eta = Math.max(1, Math.min(90, Math.round(dist * 2.5 + 2)));
    return {
      helperId: h.helperId,
      distanceKm: dist,
      etaMinutes: eta,
      source: 'haversine_fallback',
    };
  };

  const apiKey = getMapsApiKey();
  if (!apiKey || apiKey.startsWith('MY_')) {
    for (const h of uncached) {
      result.set(h.helperId, buildFallback(h));
    }
    return result;
  }

  // Respect computeRouteMatrix element limit (625 max; batch at 25 origins per request)
  const batch = uncached.slice(0, 25);
  try {
    const matrixRes = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
      method: 'POST',
      signal: AbortSignal.timeout(4000),
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'originIndex,destinationIndex,duration,distanceMeters,status,condition',
        'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
      },
      body: JSON.stringify({
        origins: batch.map((h) => ({
          waypoint: {
            location: {
              latLng: { latitude: h.lat, longitude: h.lng },
            },
          },
        })),
        destinations: [
          {
            waypoint: {
              location: {
                latLng: { latitude: pickupLat, longitude: pickupLng },
              },
            },
          },
        ],
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
      }),
    });

    if (matrixRes.ok) {
      const elements = (await matrixRes.json()) as Array<{
        originIndex?: number;
        destinationIndex?: number;
        distanceMeters?: number;
        duration?: string;
        condition?: string;
        status?: { code?: number };
      }>;

      if (Array.isArray(elements)) {
        for (const el of elements) {
          if (typeof el.originIndex !== 'number') continue;
          const helper = batch[el.originIndex];
          if (!helper) continue;

          if (el.condition === 'ROUTE_EXISTS' && typeof el.distanceMeters === 'number') {
            const distanceKm = roundCurrency(el.distanceMeters / 1000);
            const durSec = el.duration ? Number(el.duration.replace('s', '')) : 0;
            const etaMinutes =
              Number.isFinite(durSec) && durSec > 0
                ? Math.max(1, Math.round(durSec / 60))
                : Math.max(1, Math.round(distanceKm * 2.5 + 2));

            const estimate: HelperDistanceEstimate = {
              helperId: helper.helperId,
              distanceKm,
              etaMinutes,
              source: 'google_route_matrix',
            };
            result.set(helper.helperId, estimate);

            const key = `${helper.lat.toFixed(3)},${helper.lng.toFixed(3)}->${pickupLat.toFixed(3)},${pickupLng.toFixed(3)}`;
            if (matrixPairCache.size >= 500) {
              const oldest = matrixPairCache.keys().next().value;
              if (oldest) matrixPairCache.delete(oldest);
            }
            matrixPairCache.set(key, {
              expiresAt: Date.now() + MATRIX_CACHE_TTL_MS,
              distanceKm,
              etaMinutes,
              source: 'google_route_matrix',
            });
          }
        }
      }
    }
  } catch {
    // Fall back cleanly per-helper below if network/Routes API fails
  }

  for (const h of uncached) {
    if (!result.has(h.helperId)) {
      result.set(h.helperId, buildFallback(h));
    }
  }

  return result;
}
