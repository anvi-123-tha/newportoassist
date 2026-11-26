import React, { useEffect, useState } from 'react';
import {
  Bell,
  CheckCircle2,
  ClipboardCheck,
  DollarSign,
  ExternalLink,
  Flag,
  LocateFixed,
  LogOut,
  Navigation,
  Star,
  User,
  XCircle,
} from 'lucide-react';
import { apiRequest } from '../api';
import type { BookingRecord, Language, NotificationItem, UserProfile } from '../types';
import { TrackingMap } from './TrackingMap';

type HelperTab = 'requests' | 'active' | 'earnings' | 'notifications' | 'reviews' | 'profile';

interface HelperDashboardProps {
  user: UserProfile;
  language: Language;
  bookings: BookingRecord[];
  notifications: NotificationItem[];
  onRefreshData: () => Promise<void>;
  onUserUpdated: (user: UserProfile) => void;
  onLogout: () => void;
}

export const HelperDashboard: React.FC<HelperDashboardProps> = ({
  user,
  language,
  bookings,
  notifications,
  onRefreshData,
  onUserUpdated,
  onLogout,
}) => {
  const [tab, setTab] = useState<HelperTab>('requests');
  const [reviews, setReviews] = useState<any[]>([]);
  const [otpInputs, setOtpInputs] = useState<Record<number, string>>({});
  const [qrInputs, setQrInputs] = useState<Record<number, string>>({});
  const [reportBookingId, setReportBookingId] = useState<number | null>(null);
  const [reportReason, setReportReason] = useState('Safety / Conduct Concern');
  const [reportDetails, setReportDetails] = useState('');
  const [reportBlockUser, setReportBlockUser] = useState(true);
  const [revisionBookingId, setRevisionBookingId] = useState<number | null>(null);
  const [revisionWaitingMins, setRevisionWaitingMins] = useState(15);
  const [revisionExtraBags, setRevisionExtraBags] = useState(2);
  const [revisionStopsCount, setRevisionStopsCount] = useState(0);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  // Profile fields
  const [fullName, setFullName] = useState(user.full_name);
  const [phone, setPhone] = useState(user.phone);
  const [languagesKnown, setLanguagesKnown] = useState(user.helper?.languages_known || '');
  const [experienceYears, setExperienceYears] = useState(
    String(user.helper?.experience_years || 1)
  );
  const [assistanceCategories, setAssistanceCategories] = useState(
    user.helper?.assistance_categories || ''
  );
  const [currentLocation, setCurrentLocation] = useState(user.helper?.current_location || '');
  const [avatarUrlInput, setAvatarUrlInput] = useState<string | null>(
    user.helper?.avatar_url || null
  );
  const [liveGpsEnabled, setLiveGpsEnabled] = useState(false);
  const [liveTrackingSharing, setLiveTrackingSharing] = useState(false);
  const [gpsPermissionNotice, setGpsPermissionNotice] = useState('');

  useEffect(() => {
    apiRequest<{ reviews: any[] }>('/api/helper/reviews')
      .then((res) => setReviews(res.reviews))
      .catch(() => {});
  }, [bookings]);

  useEffect(() => {
    if (navigator.permissions?.query) {
      navigator.permissions
        .query({ name: 'geolocation' as PermissionName })
        .then((status) => {
          if (status.state === 'granted') {
            setLiveGpsEnabled(true);
          }
        })
        .catch(() => {});
    }
  }, []);

  // Continuous presence heartbeat (keeps is_online = 1 while Helper Dashboard is open or revisited)
  useEffect(() => {
    let active = true;
    const sendHeartbeat = () => {
      if (!active) return;
      if (liveGpsEnabled && navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            if (!active) return;
            void apiRequest('/api/helper/heartbeat', {
              method: 'POST',
              body: JSON.stringify({
                gpsLat: Number(pos.coords.latitude.toFixed(6)),
                gpsLng: Number(pos.coords.longitude.toFixed(6)),
                permissionGranted: true,
              }),
            }).catch(() => {});
          },
          () => {
            if (!active) return;
            void apiRequest('/api/helper/heartbeat', {
              method: 'POST',
              body: JSON.stringify({ permissionGranted: false }),
            }).catch(() => {});
          },
          { enableHighAccuracy: true, timeout: 6000 }
        );
      } else {
        void apiRequest('/api/helper/heartbeat', {
          method: 'POST',
          body: JSON.stringify({ permissionGranted: false }),
        }).catch(() => {});
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        sendHeartbeat();
        void onRefreshData();
      }
    };

    sendHeartbeat();
    const timer = setInterval(sendHeartbeat, 15000);
    const pollTimer = setInterval(() => {
      if (active) void onRefreshData();
    }, 10000);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleVisibility);
    return () => {
      active = false;
      clearInterval(timer);
      clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleVisibility);
    };
  }, [liveGpsEnabled, onRefreshData]);

  const isAvailable = user.helper?.is_available === 1;
  const isBlocked =
    user.helper?.verified_status === 'BLOCKED' || user.account_status === 'BLOCKED';

  const pendingRequests = bookings.filter(
    (b) => b.assignment?.status === 'PENDING' && b.status !== 'Booking Cancelled'
  );
  const activeJobs = bookings.filter(
    (b) =>
      b.assignment?.status === 'ACCEPTED' &&
      b.status !== 'Assistance Completed' &&
      b.status !== 'Booking Cancelled'
  );

  // Automatic real-time GPS broadcasting ONLY while helper has an accepted active booking
  useEffect(() => {
    if (activeJobs.length === 0) {
      setLiveTrackingSharing(false);
      return;
    }
    if (!navigator.geolocation) {
      setGpsPermissionNotice('Browser geolocation unavailable. Use "Advance Route Step" if needed.');
      setLiveTrackingSharing(false);
      return;
    }

    let cancelled = false;
    let lastSentMs = 0;
    const jobIds = activeJobs.map((j) => j.id);

    const pushPosition = async (pos: GeolocationPosition) => {
      if (cancelled) return;
      const now = Date.now();
      if (now - lastSentMs < 5500) return;
      lastSentMs = now;
      setLiveTrackingSharing(true);
      setGpsPermissionNotice('');
      const lat = Number(pos.coords.latitude.toFixed(6));
      const lng = Number(pos.coords.longitude.toFixed(6));
      for (const jobId of jobIds) {
        await apiRequest(`/api/bookings/${jobId}/location`, {
          method: 'PATCH',
          body: JSON.stringify({
            lat,
            lng,
            locationLabel: 'Live Helper GPS Signal',
            fromBrowserGps: true,
          }),
        }).catch(() => {});
      }
    };

    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        void pushPosition(pos);
      },
      () => {
        if (!cancelled) {
          setLiveTrackingSharing(false);
          setGpsPermissionNotice('GPS permission not granted. Enable location permission to stream live helper tracking to the passenger.');
        }
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
    );

    return () => {
      cancelled = true;
      navigator.geolocation.clearWatch(watchId);
      setLiveTrackingSharing(false);
    };
  }, [activeJobs.map((j) => `${j.id}:${j.status}`).join('|')]);
  const completedJobs = bookings.filter((b) => b.status === 'Assistance Completed');
  const historyJobs = bookings.filter(
    (b) => b.status === 'Assistance Completed' || b.status === 'Booking Cancelled'
  );
  const helperPayout = (b: BookingRecord) => Number((b.helper_payment ?? b.estimated_fare) || 0);
  const totalEarnings = completedJobs.reduce((sum, b) => sum + helperPayout(b), 0);

  const shareCurrentGpsNow = async () => {
    setErr('');
    setMsg('');
    if (!navigator.geolocation) {
      setErr('Browser geolocation is unavailable.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const gpsLat = Number(pos.coords.latitude.toFixed(6));
        const gpsLng = Number(pos.coords.longitude.toFixed(6));
        setLiveGpsEnabled(true);
        try {
          await apiRequest('/api/helper/heartbeat', {
            method: 'POST',
            body: JSON.stringify({ gpsLat, gpsLng, permissionGranted: true }),
          });
          const me = await apiRequest<{ user: UserProfile }>('/api/auth/me');
          onUserUpdated(me.user);
          setMsg(`Live GPS location updated (${gpsLat}, ${gpsLng}). You are now eligible for automatic matching.`);
        } catch (e: any) {
          setErr(e.message || 'Unable to save GPS location.');
        }
      },
      () => {
        setErr('Location permission was denied. Please allow GPS access in your browser so passengers can match with you.');
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  };

  const toggleAvailability = async () => {
    setErr('');
    setMsg('');
    const nextAvailable = !isAvailable;
    if (nextAvailable && navigator.geolocation) {
      setLiveGpsEnabled(true);
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          const gpsLat = Number(pos.coords.latitude.toFixed(6));
          const gpsLng = Number(pos.coords.longitude.toFixed(6));
          try {
            const res = await apiRequest<{ user: UserProfile }>('/api/helper/availability', {
              method: 'PATCH',
              body: JSON.stringify({
                isAvailable: true,
                gpsLat,
                gpsLng,
                permissionGranted: true,
              }),
            });
            onUserUpdated(res.user);
            setMsg('Availability updated to Available with live GPS location.');
          } catch (e: any) {
            setErr(e.message || 'Unable to change availability.');
          }
        },
        async () => {
          try {
            const res = await apiRequest<{ user: UserProfile }>('/api/helper/availability', {
              method: 'PATCH',
              body: JSON.stringify({ isAvailable: true }),
            });
            onUserUpdated(res.user);
            setMsg('Availability updated to Available. Click "Share GPS Location Now" if location was blocked.');
          } catch (e: any) {
            setErr(e.message || 'Unable to change availability.');
          }
        },
        { enableHighAccuracy: true, timeout: 6000 }
      );
      return;
    }

    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/helper/availability', {
        method: 'PATCH',
        body: JSON.stringify({ isAvailable: nextAvailable }),
      });
      onUserUpdated(res.user);
      setMsg(`Availability updated to ${nextAvailable ? 'Available' : 'Unavailable'}.`);
    } catch (e: any) {
      setErr(e.message || 'Unable to change availability.');
    }
  };

  const respondAssignment = async (assignmentId: number, action: 'ACCEPT' | 'REJECT') => {
    setErr('');
    setMsg('');
    try {
      await apiRequest(`/api/helper/assignments/${assignmentId}/respond`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      setMsg(
        action === 'ACCEPT'
          ? 'Booking accepted! Passenger contact unlocked — navigate to pickup location.'
          : 'Booking rejected. Request automatically passed to the next available helper.'
      );
      if (action === 'ACCEPT') setTab('active');
      await onRefreshData();
    } catch (e: any) {
      setErr(e.message || 'Action failed.');
    }
  };

  const submitFareRevision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!revisionBookingId) return;
    setErr('');
    setMsg('');
    try {
      await apiRequest(`/api/bookings/${revisionBookingId}/request-fare-revision`, {
        method: 'POST',
        body: JSON.stringify({
          numBags: revisionExtraBags,
          stopsCount: revisionStopsCount,
          waitingMinutes: revisionWaitingMins,
        }),
      });
      setMsg('Fare revision request sent to passenger for approval.');
      setRevisionBookingId(null);
      await onRefreshData();
    } catch (e: any) {
      setErr(e.message || 'Unable to request fare revision.');
    }
  };

  const updateStatus = async (bookingId: number, status: string) => {
    setErr('');
    setMsg('');
    try {
      await apiRequest(`/api/bookings/${bookingId}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      setMsg(`Booking status updated to "${status}".`);
      await onRefreshData();
    } catch (e: any) {
      setErr(e.message || 'Could not update status.');
    }
  };

  const broadcastBrowserGps = (booking: BookingRecord) => {
    setErr('');
    if (!navigator.geolocation) {
      setErr('Geolocation unavailable in this browser.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          await apiRequest(`/api/bookings/${booking.id}/location`, {
            method: 'PATCH',
            body: JSON.stringify({
              lat: pos.coords.latitude,
              lng: pos.coords.longitude,
              locationLabel: 'Live Helper GPS Signal',
              fromBrowserGps: true,
            }),
          });
          setMsg('Live browser GPS location broadcast to passenger map.');
          await onRefreshData();
        } catch (e: any) {
          setErr(e.message || 'Failed to update location.');
        }
      },
      () => {
        setErr('Location permission denied. Use "Move Step Toward Pickup" to update route.');
      }
    );
  };

  const stepTowardPickup = async (booking: BookingRecord) => {
    if (!booking.assignment) return;
    setErr('');
    const currLat =
      typeof booking.assignment.helper_lat === 'number' && Number.isFinite(booking.assignment.helper_lat)
        ? booking.assignment.helper_lat
        : user.helper?.gps_lat ?? booking.pickup_lat + 0.012;
    const currLng =
      typeof booking.assignment.helper_lng === 'number' && Number.isFinite(booking.assignment.helper_lng)
        ? booking.assignment.helper_lng
        : user.helper?.gps_lng ?? booking.pickup_lng + 0.012;
    const nextLat = Number((currLat + (booking.pickup_lat - currLat) * 0.45).toFixed(6));
    const nextLng = Number((currLng + (booking.pickup_lng - currLng) * 0.45).toFixed(6));
    try {
      await apiRequest(`/api/bookings/${booking.id}/location`, {
        method: 'PATCH',
        body: JSON.stringify({
          lat: nextLat,
          lng: nextLng,
          locationLabel: `En route to ${booking.pickup_location}`,
        }),
      });
      setMsg('Location updated along station route.');
      await onRefreshData();
    } catch (e: any) {
      setErr(e.message || 'Failed to move location.');
    }
  };

  const submitSafetyReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reportBookingId) return;
    setErr('');
    setMsg('');
    try {
      const res = await apiRequest<{ message: string }>('/api/reports', {
        method: 'POST',
        body: JSON.stringify({
          bookingId: reportBookingId,
          reason: reportReason,
          details: reportDetails,
          blockUser: reportBlockUser,
        }),
      });
      setMsg(res.message);
      setReportBookingId(null);
      setReportDetails('');
      await onRefreshData();
    } catch (e: any) {
      setErr(e.message || 'Unable to submit report.');
    }
  };

  const verifyHandover = async (bookingId: number) => {
    setErr('');
    setMsg('');
    const otpCode = otpInputs[bookingId] || '';
    const qrToken = qrInputs[bookingId] || '';
    if (!otpCode && !qrToken) {
      setErr('Enter the passenger 6-digit OTP or QR token.');
      return;
    }
    try {
      await apiRequest(`/api/bookings/${bookingId}/verify-handover`, {
        method: 'POST',
        body: JSON.stringify({ otpCode, qrToken }),
      });
      setMsg('Handover OTP/QR verified! Assistance marked completed.');
      await onRefreshData();
    } catch (e: any) {
      setErr(e.message || 'OTP/QR verification failed.');
    }
  };

  const handleMarkNotificationsRead = async () => {
    await apiRequest('/api/notifications/read-all', { method: 'PATCH' }).catch(() => {});
    await onRefreshData();
  };

  const unreadCount = notifications.filter((n) => n.is_read === 0).length;

  const handleAvatarUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    setErr('');
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setErr('Please choose a PNG, JPEG, or WebP image.');
      return;
    }
    if (file.size > 450 * 1024) {
      setErr('Profile picture must be smaller than 450 KB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setAvatarUrlInput(reader.result);
      }
    };
    reader.readAsDataURL(file);
  };

  const saveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    setMsg('');
    try {
      const res = await apiRequest<{ user: UserProfile }>('/api/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          fullName,
          phone,
          languagesKnown,
          experienceYears: Number(experienceYears) || 1,
          assistanceCategories,
          currentLocation,
          avatarUrl: avatarUrlInput,
        }),
      });
      onUserUpdated(res.user);
      setMsg('Helper profile updated.');
    } catch (e: any) {
      setErr(e.message || 'Could not save profile.');
    }
  };

  const helperAvatarSrc = user.helper?.avatar_url?.trim() ? user.helper.avatar_url.trim() : null;
  const hasReviews = (user.helper?.total_reviews || 0) > 0;

  return (
    <div className="bg-[#F5F8FC] min-h-[calc(100vh-140px)]">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8 grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Sidebar */}
        <aside className="lg:col-span-3 pa-card p-4 space-y-2">
          <div className="flex items-center gap-3 px-2 pb-3 border-b border-slate-200/80">
            {helperAvatarSrc ? (
              <img
                src={helperAvatarSrc}
                alt={user.full_name}
                referrerPolicy="no-referrer"
                className="w-12 h-12 rounded-lg object-cover border border-slate-200 shrink-0"
              />
            ) : (
              <div className="w-12 h-12 rounded-lg bg-[#EAF4FF] text-[#123B67] font-display font-bold text-lg flex items-center justify-center shrink-0">
                {user.full_name.charAt(0).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <p className="font-display font-bold text-[#0B2545] truncate">{user.full_name}</p>
              <p className="text-xs text-[#526174] tabular-nums">
                {hasReviews ? `${(user.helper?.rating || 0).toFixed(1)}/5` : 'New Helper'} · {user.helper?.completed_jobs || 0} trips
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isBlocked}
            onClick={toggleAvailability}
            className={`w-full py-2.5 px-3 rounded-lg text-sm font-semibold border transition-colors disabled:opacity-50 ${
              isAvailable && !isBlocked
                ? 'bg-teal-50 border-[#16A6A1] text-[#11827E]'
                : 'bg-slate-100 border-slate-300 text-slate-700'
            }`}
          >
            Status:{' '}
            {isBlocked
              ? 'Account Blocked'
              : isAvailable
              ? 'Available for Match'
              : 'Unavailable'}
          </button>

          <button
            type="button"
            onClick={() => setLiveGpsEnabled((prev) => !prev)}
            className={`w-full py-2 px-3 rounded-lg text-xs font-semibold border transition-colors flex items-center justify-center gap-1.5 ${
              liveGpsEnabled
                ? 'bg-[#EAF4FF] border-[#123B67]/30 text-[#123B67]'
                : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
            }`}
          >
            <LocateFixed className="w-3.5 h-3.5 text-[#16A6A1]" />
            <span>{liveGpsEnabled ? 'Live GPS Distance: On' : 'Share Live GPS Distance'}</span>
          </button>
          <p className="text-[11px] text-[#526174] leading-snug px-1">
            GPS permission lets PortoAssist measure distance to nearby passengers and stream your live location only after you accept a booking until handover completion or cancellation.
          </p>

          {[
            { id: 'requests', label: `Booking Requests (${pendingRequests.length})`, icon: <ClipboardCheck className="w-4 h-4" /> },
            { id: 'active', label: `My Assigned Bookings (${activeJobs.length})`, icon: <Navigation className="w-4 h-4" /> },
            { id: 'earnings', label: 'Earnings & History', icon: <DollarSign className="w-4 h-4" /> },
            { id: 'notifications', label: `Notifications (${unreadCount})`, icon: <Bell className="w-4 h-4" /> },
            { id: 'reviews', label: 'Ratings & Reviews', icon: <Star className="w-4 h-4" /> },
            { id: 'profile', label: 'My Profile', icon: <User className="w-4 h-4" /> },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id as HelperTab)}
              className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                tab === item.id
                  ? 'bg-[#EAF4FF] text-[#123B67] font-semibold'
                  : 'text-slate-600 hover:bg-slate-50'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}

          <div className="pt-2 mt-2 border-t border-slate-200/80">
            <button
              type="button"
              onClick={onLogout}
              className="w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-sm font-semibold text-red-700 hover:bg-red-50 transition-colors"
            >
              <LogOut className="w-4 h-4" />
              <span>Logout</span>
            </button>
          </div>
        </aside>

        {/* Main Panel */}
        <main className="lg:col-span-9 space-y-6">
          {isBlocked && (
            <div className="bg-red-50 border border-red-200 rounded-xl p-5 space-y-1.5 text-red-900">
              <p className="font-display text-base font-bold">
                Helper Account Blocked
              </p>
              <p className="text-sm leading-relaxed">
                This helper account has been automatically restricted due to multiple safety reports. Contact PortoAssist Support if you believe this was in error.
              </p>
            </div>
          )}

          {isAvailable && !isBlocked && (!user.helper?.gps_lat || !user.helper?.gps_lng) && (
            <div className="bg-amber-50 border border-amber-300 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-amber-950">
              <div className="space-y-0.5">
                <p className="font-display text-sm font-bold">
                  Live Location Missing — Action Required for Automatic Matching
                </p>
                <p className="text-xs text-amber-900">
                  You are marked Available, but no live GPS coordinates are saved yet. Share your GPS location so nearby passengers can be automatically matched to you.
                </p>
              </div>
              <button
                type="button"
                onClick={shareCurrentGpsNow}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#123B67] hover:bg-[#0B2545] text-white text-xs font-semibold shrink-0"
              >
                <LocateFixed className="w-3.5 h-3.5 text-[#16A6A1]" />
                Share GPS Location Now
              </button>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="pa-card p-4">
              <p className="text-xs text-[#526174]">Pending Requests</p>
              <p className="font-mono text-2xl font-bold text-[#0B2545] mt-1 tabular-nums">
                {pendingRequests.length}
              </p>
            </div>
            <div className="pa-card p-4">
              <p className="text-xs text-[#526174]">Active Assignments</p>
              <p className="font-mono text-2xl font-bold text-[#16A6A1] mt-1 tabular-nums">
                {activeJobs.length}
              </p>
            </div>
            <div className="pa-card p-4">
              <p className="text-xs text-[#526174]">Completed Trips</p>
              <p className="font-mono text-2xl font-bold text-[#0B2545] mt-1 tabular-nums">
                {completedJobs.length}
              </p>
            </div>
            <div className="pa-card p-4">
              <p className="text-xs text-[#526174]">Total Helper Payout</p>
              <p className="font-mono text-2xl font-bold text-[#0B2545] mt-1 tabular-nums">
                ₹{totalEarnings.toFixed(2)}
              </p>
            </div>
          </div>

          {msg && (
            <div className="p-3.5 rounded-lg bg-teal-50 border border-teal-200 text-sm text-teal-900 font-medium">
              {msg}
            </div>
          )}
          {err && (
            <div className="p-3.5 rounded-lg bg-red-50 border border-red-200 text-sm text-red-800 font-medium">
              {err}
            </div>
          )}

          {/* NEW BOOKING REQUESTS */}
          {tab === 'requests' && (
            <div className="pa-card p-6 space-y-4">
              <h2 className="font-display text-lg font-bold text-[#0B2545]">
                Incoming Assistance Requests
              </h2>
              {pendingRequests.length === 0 ? (
                <p className="text-sm text-slate-500 py-6 text-center">
                  No pending requests right now. Keep your status set to Available to receive matches.
                </p>
              ) : (
                <div className="space-y-4">
                  {pendingRequests.map((b) => {
                    const pickupDistText =
                      b.assignment?.distance_km !== null && b.assignment?.distance_km !== undefined
                        ? `${b.assignment.distance_km} km to pickup`
                        : 'Distance unavailable';
                    const pickupEtaText =
                      b.assignment?.eta_minutes !== null && b.assignment?.eta_minutes !== undefined
                        ? `ETA ${b.assignment.eta_minutes} min`
                        : 'ETA unavailable';
                    return (
                      <div
                        key={b.id}
                        className="border border-slate-200 rounded-xl p-5 space-y-4 bg-[#EAF4FF]/30"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div>
                            <p className="font-mono text-xs text-slate-500">
                              #{b.id} · {b.booking_code} · {b.travel_type} · {b.travel_date} {b.travel_time}
                            </p>
                            <h3 className="font-display font-bold text-lg text-[#123B67] mt-0.5">
                              {b.passenger_name}{' '}
                              <span className="text-xs font-mono font-normal text-slate-600">
                                ({b.passenger_phone} · Contact unlocked on accept)
                              </span>
                            </h3>
                            <p className="text-sm text-slate-700 mt-1">
                              <strong>Pickup:</strong> {b.pickup_location}
                            </p>
                            {b.stops && b.stops.length > 0 && (
                              <div className="mt-1 space-y-0.5">
                                {b.stops.map((stop) => (
                                  <p key={stop.id ?? stop.stop_order} className="text-sm text-amber-900">
                                    <strong>Stop {stop.stop_order}:</strong> {stop.address}
                                  </p>
                                ))}
                              </div>
                            )}
                            <p className="text-sm text-slate-700">
                              <strong>Drop-off:</strong> {b.dropoff_location}
                            </p>
                            <p className="text-xs font-semibold text-[#123B67] mt-1.5 tabular-nums">
                              Pickup Distance: {pickupDistText} ({pickupEtaText}) · Trip Distance: {b.distance_km} km
                            </p>
                          </div>
                          <div className="text-right space-y-1">
                            <div>
                              <span className="block text-[11px] font-semibold uppercase tracking-wide text-[#11827E]">
                                Est. Helper Payment
                              </span>
                              <span className="font-mono text-xl font-bold text-[#123B67] tabular-nums">
                                ₹{helperPayout(b).toFixed(2)}
                              </span>
                            </div>
                            <p className="text-xs text-slate-600 tabular-nums">
                              Booking Fare: <strong>₹{b.estimated_fare.toFixed(2)}</strong>
                            </p>
                            <p className="text-xs text-slate-600">
                              {b.num_bags} {b.luggage_type || 'Medium'} bag{b.num_bags === 1 ? '' : 's'} · {b.luggage_weight_kg} kg
                            </p>
                            <p className="text-xs font-medium text-[#11827E]">
                              {b.wheelchair_assistance
                                ? 'Wheelchair Needed'
                                : b.mobility_assistance
                                ? 'Mobility Support'
                                : 'Luggage Only'}
                            </p>
                          </div>
                        </div>

                        {b.special_requirements && (
                          <p className="text-xs bg-white p-2.5 rounded border border-slate-200 text-slate-700">
                            <strong>Passenger Note:</strong> {b.special_requirements}
                          </p>
                        )}

                        <div className="flex flex-wrap gap-3 pt-1">
                          <button
                            type="button"
                            onClick={() => respondAssignment(b.assignment!.id, 'ACCEPT')}
                            className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-lg bg-[#16A6A1] hover:bg-[#11827E] text-white text-sm font-semibold"
                          >
                            <CheckCircle2 className="w-4 h-4" />
                            Accept Booking
                          </button>
                          <button
                            type="button"
                            onClick={() => respondAssignment(b.assignment!.id, 'REJECT')}
                            className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-lg border border-red-300 bg-white hover:bg-red-50 text-red-700 text-sm font-semibold"
                          >
                            <XCircle className="w-4 h-4" />
                            Reject Booking
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* ACTIVE ASSIGNMENTS + NAVIGATION + OTP HANDOVER */}
          {tab === 'active' && (
            <div className="space-y-6">
              {activeJobs.length > 0 && (
                <div
                  className={`p-3.5 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ${
                    liveTrackingSharing
                      ? 'bg-teal-50 border-teal-200 text-teal-950 font-semibold'
                      : 'bg-[#EAF4FF] border-blue-200 text-[#123B67]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2">
                    <LocateFixed className="w-4 h-4 text-[#16A6A1] shrink-0" />
                    {liveTrackingSharing
                      ? 'Live Location Sharing Active — Passenger can track your arrival on Google Maps until completion or cancellation.'
                      : gpsPermissionNotice || 'Active trip ready: live GPS sharing runs automatically when browser location permission is granted.'}
                  </span>
                </div>
              )}

              {activeJobs.length === 0 ? (
                <div className="pa-card p-8 text-center text-sm text-[#526174]">
                  No active assignments. Accept a request from the New Requests tab.
                </div>
              ) : (
                activeJobs.map((b) => (
                  <div key={b.id} className="space-y-4">
                    <div className="pa-card p-6 space-y-4">
                      <div className="flex flex-wrap items-start justify-between gap-4">
                        <div>
                          <p className="font-mono text-xs text-[#526174]">
                            {b.booking_code} · {b.travel_type}
                          </p>
                          <h2 className="font-display text-xl font-bold text-[#123B67]">
                            Passenger: {b.passenger_name} · {b.passenger_phone}
                          </h2>
                          <p className="text-sm text-slate-700 mt-1">
                            <strong>Pickup:</strong> {b.pickup_location}
                          </p>
                          {b.stops && b.stops.length > 0 && (
                            <div className="mt-0.5 space-y-0.5">
                              {b.stops.map((stop) => (
                                <p key={stop.id ?? stop.stop_order} className="text-sm text-amber-900">
                                  <strong>Stop {stop.stop_order}:</strong> {stop.address}
                                </p>
                              ))}
                            </div>
                          )}
                          <p className="text-sm text-slate-700">
                            <strong>Destination:</strong> {b.dropoff_location}
                          </p>
                          <p className="text-xs text-slate-600 mt-1 tabular-nums">
                            {b.distance_km} km ({b.estimated_duration_min} mins) · {b.num_bags}{' '}
                            {b.luggage_type || 'Medium'} bags ({b.luggage_weight_kg} kg) · Helper Payout:{' '}
                            <strong className="text-[#11827E]">₹{helperPayout(b).toFixed(2)}</strong> · Status:{' '}
                            <strong>{b.status}</strong> · Payment: {b.payment_method} ({b.payment?.status})
                          </p>
                          {b.revised_fare_status === 'PENDING_APPROVAL' && (
                            <p className="text-xs text-amber-800 font-semibold mt-1">
                              Fare revision (₹{Number(b.revised_fare ?? b.estimated_fare).toFixed(2)}) awaiting passenger approval.
                            </p>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <a
                            href={`https://www.google.com/maps/dir/?api=1&destination=${b.pickup_lat},${b.pickup_lng}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 text-slate-700 text-xs font-semibold hover:bg-slate-50"
                          >
                            <ExternalLink className="w-3.5 h-3.5 text-[#16A6A1]" />
                            Navigate to Pickup
                          </a>
                          {b.stops && b.stops.length > 0 && (
                            <a
                              href={`https://www.google.com/maps/dir/?api=1&origin=${b.pickup_lat},${b.pickup_lng}&destination=${b.dropoff_lat},${b.dropoff_lng}&waypoints=${encodeURIComponent(
                                b.stops.map((s) => `${s.lat},${s.lng}`).join('|')
                              )}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-amber-300 bg-amber-50 text-amber-900 text-xs font-semibold hover:bg-amber-100"
                            >
                              <ExternalLink className="w-3.5 h-3.5 text-amber-700" />
                              Navigate Route ({b.stops.length} Stop{b.stops.length > 1 ? 's' : ''})
                            </a>
                          )}
                          <a
                            href={`https://www.google.com/maps/dir/?api=1&destination=${b.dropoff_lat},${b.dropoff_lng}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-300 text-slate-700 text-xs font-semibold hover:bg-slate-50"
                          >
                            <ExternalLink className="w-3.5 h-3.5 text-[#123B67]" />
                            Navigate to Destination
                          </a>
                          <button
                            type="button"
                            onClick={() => broadcastBrowserGps(b)}
                            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#123B67] text-[#123B67] text-xs font-semibold hover:bg-[#EAF4FF]"
                          >
                            <LocateFixed className="w-3.5 h-3.5" />
                            Send Real Browser GPS
                          </button>
                          <button
                            type="button"
                            onClick={() => stepTowardPickup(b)}
                            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#EAF4FF] text-[#123B67] text-xs font-semibold hover:bg-blue-100"
                          >
                            <Navigation className="w-3.5 h-3.5" />
                            Advance Route Step
                          </button>
                          {(b.status === 'Helper Accepted' || b.status === 'Helper Assigned') && (
                            <button
                              type="button"
                              onClick={() => updateStatus(b.id, 'Helper On the Way')}
                              className="px-3.5 py-2 rounded-lg bg-[#16A6A1] text-white text-xs font-semibold"
                            >
                              On the Way
                            </button>
                          )}
                          {b.status === 'Helper On the Way' && (
                            <button
                              type="button"
                              onClick={() => updateStatus(b.id, 'Helper Arrived')}
                              className="px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold"
                            >
                              Mark Arrived at Pickup
                            </button>
                          )}
                          {b.status === 'Helper Arrived' && (
                            <button
                              type="button"
                              onClick={() => updateStatus(b.id, 'Assistance Started')}
                              className="px-3.5 py-2 rounded-lg bg-[#123B67] hover:bg-[#0B2545] text-white text-xs font-semibold"
                            >
                              Start Assistance
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              if (revisionBookingId === b.id) {
                                setRevisionBookingId(null);
                              } else {
                                setRevisionBookingId(b.id);
                                setRevisionExtraBags(b.num_bags);
                                setRevisionStopsCount(b.stops_count ?? b.stops?.length ?? 0);
                                setRevisionWaitingMins(b.waiting_minutes ?? 15);
                              }
                            }}
                            className="px-3 py-2 rounded-lg border border-amber-300 bg-amber-50 text-amber-900 text-xs font-semibold hover:bg-amber-100"
                          >
                            Request Fare Revision
                          </button>
                          <button
                            type="button"
                            onClick={() => setReportBookingId(reportBookingId === b.id ? null : b.id)}
                            className="inline-flex items-center gap-1 px-3 py-2 rounded-lg border border-red-200 text-red-700 text-xs font-semibold hover:bg-red-50"
                          >
                            <Flag className="w-3.5 h-3.5" />
                            Report / Block
                          </button>
                        </div>
                      </div>

                      {revisionBookingId === b.id && (
                        <form
                          onSubmit={submitFareRevision}
                          className="p-4 rounded-xl bg-amber-50/70 border border-amber-200 space-y-3"
                        >
                          <h3 className="font-display font-bold text-sm text-amber-950">
                            Request Passenger-Approved Fare Revision
                          </h3>
                          <p className="text-xs text-amber-900">
                            Locked fares require explicit passenger approval for extra waiting time (&gt;10 min free), additional bags, or added stops.
                          </p>
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                            <div>
                              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                                Total Bags
                              </label>
                              <input
                                type="number"
                                min={1}
                                max={15}
                                value={revisionExtraBags}
                                onChange={(e) => setRevisionExtraBags(Math.max(1, Number(e.target.value)))}
                                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs tabular-nums"
                              />
                            </div>
                            <div>
                              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                                Total Stops
                              </label>
                              <input
                                type="number"
                                min={0}
                                max={5}
                                value={revisionStopsCount}
                                onChange={(e) => setRevisionStopsCount(Math.max(0, Number(e.target.value)))}
                                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs tabular-nums"
                              />
                            </div>
                            <div>
                              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                                Total Waiting (mins)
                              </label>
                              <input
                                type="number"
                                min={0}
                                max={180}
                                value={revisionWaitingMins}
                                onChange={(e) => setRevisionWaitingMins(Math.max(0, Number(e.target.value)))}
                                className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs tabular-nums"
                              />
                            </div>
                          </div>
                          <div className="flex gap-2">
                            <button
                              type="submit"
                              className="px-4 py-2 rounded-lg bg-[#123B67] text-white text-xs font-semibold"
                            >
                              Send for Passenger Approval
                            </button>
                            <button
                              type="button"
                              onClick={() => setRevisionBookingId(null)}
                              className="px-4 py-2 rounded-lg bg-white border border-slate-300 text-xs font-semibold"
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      )}

                      {reportBookingId === b.id && (
                        <form
                          onSubmit={submitSafetyReport}
                          className="p-4 rounded-xl bg-red-50/70 border border-red-200 space-y-3"
                        >
                          <h3 className="font-display font-bold text-sm text-red-900">
                            Report or Block Passenger ({b.passenger_name})
                          </h3>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <select
                              value={reportReason}
                              onChange={(e) => setReportReason(e.target.value)}
                              className="px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs"
                            >
                              <option>Safety / Conduct Concern</option>
                              <option>No-Show at Pickup</option>
                              <option>Misleading Luggage Info</option>
                              <option>Harassment or Abuse</option>
                            </select>
                            <label className="inline-flex items-center gap-2 text-xs text-slate-800 font-medium">
                              <input
                                type="checkbox"
                                checked={reportBlockUser}
                                onChange={(e) => setReportBlockUser(e.target.checked)}
                              />
                              Block future bookings from this passenger
                            </label>
                          </div>
                          <textarea
                            rows={2}
                            value={reportDetails}
                            onChange={(e) => setReportDetails(e.target.value)}
                            placeholder="Optional details..."
                            className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-xs"
                          />
                          <div className="flex gap-2">
                            <button
                              type="submit"
                              className="px-4 py-2 rounded-lg bg-red-700 text-white text-xs font-semibold"
                            >
                              Submit Safety Report
                            </button>
                            <button
                              type="button"
                              onClick={() => setReportBookingId(null)}
                              className="px-4 py-2 rounded-lg bg-white border border-slate-300 text-xs font-semibold"
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      )}

                      {/* Secure OTP / QR Handover Verification Form */}
                      <div className="bg-[#EAF4FF]/60 border border-blue-200 rounded-xl p-4 space-y-3">
                        <h3 className="font-display font-bold text-sm text-[#123B67]">
                          Secure Handover Verification (Required to Complete)
                        </h3>
                        <p className="text-xs text-slate-600">
                          Ask the passenger for their 6-digit OTP or scan/paste their QR verification token when luggage is handed over.
                        </p>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                          <input
                            type="text"
                            placeholder="Enter 6-digit OTP"
                            value={otpInputs[b.id] || ''}
                            onChange={(e) =>
                              setOtpInputs((prev) => ({ ...prev, [b.id]: e.target.value }))
                            }
                            className="px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-mono"
                          />
                          <input
                            type="text"
                            placeholder="Or paste QR token (PA-QR-...)"
                            value={qrInputs[b.id] || ''}
                            onChange={(e) =>
                              setQrInputs((prev) => ({ ...prev, [b.id]: e.target.value }))
                            }
                            className="px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-mono"
                          />
                          <button
                            type="button"
                            onClick={() => verifyHandover(b.id)}
                            className="px-4 py-2 rounded-lg bg-[#16A6A1] hover:bg-[#11827E] text-white text-sm font-semibold"
                          >
                            Verify &amp; Complete
                          </button>
                        </div>
                      </div>
                    </div>

                    <TrackingMap booking={b} language={language} showOtpPanel={false} />
                  </div>
                ))
              )}
            </div>
          )}

          {/* EARNINGS & HISTORY */}
          {tab === 'earnings' && (
            <div className="pa-card p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-lg font-bold text-[#0B2545]">
                  Earnings &amp; Booking History
                </h2>
                <span className="font-mono text-sm font-bold text-[#11827E] tabular-nums">
                  Total Earned: ₹{totalEarnings.toFixed(2)}
                </span>
              </div>
              {historyJobs.length === 0 ? (
                <p className="text-sm text-slate-500 py-4">No completed or past trips yet.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-slate-200 text-xs text-slate-500">
                        <th className="py-2 pr-4">Booking</th>
                        <th className="py-2 pr-4">Passenger</th>
                        <th className="py-2 pr-4">Hub &amp; Route</th>
                        <th className="py-2 pr-4">Status</th>
                        <th className="py-2 pr-4">Method</th>
                        <th className="py-2 text-right">Helper Payout</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {historyJobs.map((b) => (
                        <tr key={b.id}>
                          <td className="py-3 pr-4 font-mono text-xs">{b.booking_code}</td>
                          <td className="py-3 pr-4">{b.passenger_name}</td>
                          <td className="py-3 pr-4 text-xs text-slate-600">
                            {[b.pickup_location, ...(b.stops || []).map((s) => s.address), b.dropoff_location].join(' → ')}
                          </td>
                          <td className="py-3 pr-4 text-xs font-medium text-[#123B67]">
                            {b.status}
                          </td>
                          <td className="py-3 pr-4 text-xs">{b.payment_method}</td>
                          <td className="py-3 text-right font-mono font-semibold text-[#11827E] tabular-nums">
                            {b.status === 'Assistance Completed' ? `₹${helperPayout(b).toFixed(2)}` : '₹0.00'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* NOTIFICATIONS */}
          {tab === 'notifications' && (
            <div className="pa-card p-6 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-display text-lg font-bold text-[#0B2545]">
                  Helper Notifications ({unreadCount} unread)
                </h2>
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={handleMarkNotificationsRead}
                    className="px-3.5 py-1.5 rounded-lg bg-[#EAF4FF] text-[#123B67] text-xs font-semibold hover:bg-blue-100"
                  >
                    Mark All as Read
                  </button>
                )}
              </div>
              {notifications.length === 0 ? (
                <p className="text-sm text-slate-500 py-4">No notifications yet.</p>
              ) : (
                <div className="divide-y divide-slate-100">
                  {notifications.map((n) => (
                    <div key={n.id} className="py-3 flex items-start justify-between gap-4">
                      <div>
                        <p className="text-sm font-semibold text-[#123B67]">{n.title}</p>
                        <p className="text-xs text-slate-600 mt-0.5">{n.message}</p>
                      </div>
                      <span className="text-[11px] font-mono text-slate-400 shrink-0">
                        {n.created_at.slice(0, 16)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* RATINGS & REVIEWS */}
          {tab === 'reviews' && (
            <div className="pa-card p-6 space-y-4">
              <h2 className="font-display text-lg font-bold text-[#0B2545]">
                Passenger Ratings &amp; Reviews
              </h2>
              {reviews.length === 0 ? (
                <p className="text-sm text-slate-500">No passenger reviews yet.</p>
              ) : (
                <div className="space-y-3">
                  {reviews.map((r) => (
                    <div key={r.id} className="p-4 rounded-lg border border-slate-200 space-y-1">
                      <div className="flex items-center justify-between">
                        <p className="font-semibold text-sm text-[#123B67]">
                          {r.passenger_name} · <span className="font-mono text-xs">{r.booking_code}</span>
                        </p>
                        <span className="font-mono text-sm font-bold text-amber-600">
                          {r.rating} ★
                        </span>
                      </div>
                      <p className="text-sm text-slate-700">{r.comment}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* HELPER PROFILE */}
          {tab === 'profile' && (
            <form
              onSubmit={saveProfile}
              className="pa-card p-6 space-y-4"
            >
              <h2 className="font-display text-lg font-bold text-[#0B2545]">
                Helper Profile Settings
              </h2>
              <div className="flex flex-wrap items-center gap-4 pb-2 border-b border-slate-100">
                {avatarUrlInput ? (
                  <img
                    src={avatarUrlInput}
                    alt={fullName}
                    className="w-16 h-16 rounded-xl object-cover border border-slate-200"
                  />
                ) : (
                  <div className="w-16 h-16 rounded-xl bg-[#EAF4FF] text-[#123B67] font-display font-bold text-xl flex items-center justify-center">
                    {fullName.charAt(0).toUpperCase()}
                  </div>
                )}
                <div className="space-y-1.5">
                  <label className="inline-block px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-[#123B67] cursor-pointer">
                    Upload Profile Picture
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={handleAvatarUpload}
                      className="hidden"
                    />
                  </label>
                  {avatarUrlInput && (
                    <button
                      type="button"
                      onClick={() => setAvatarUrlInput(null)}
                      className="ml-2 px-3 py-2 rounded-lg border border-red-200 text-xs font-semibold text-red-700 hover:bg-red-50"
                    >
                      Remove Photo
                    </button>
                  )}
                  <p className="text-[11px] text-slate-500">
                    Optional PNG, JPEG, or WebP image (max 450 KB).
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Full Name
                  </label>
                  <input
                    type="text"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Phone Number
                  </label>
                  <input
                    type="tel"
                    required
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Languages Known
                  </label>
                  <input
                    type="text"
                    value={languagesKnown}
                    onChange={(e) => setLanguagesKnown(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Experience (Years)
                  </label>
                  <input
                    type="number"
                    value={experienceYears}
                    onChange={(e) => setExperienceYears(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 text-sm"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Assistance Categories
                  </label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-2">
                    {['Luggage Porter', 'Mobility Support', 'Wheelchair Support', 'Senior Citizen Care'].map(
                      (cat) => {
                        const checked = assistanceCategories
                          .toLowerCase()
                          .includes(cat.toLowerCase().split(' ')[0]);
                        return (
                          <label
                            key={cat}
                            className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-xs text-slate-700 cursor-pointer hover:bg-slate-100"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                const current = assistanceCategories
                                  .split(',')
                                  .map((s) => s.trim())
                                  .filter(Boolean);
                                const keyword = cat.toLowerCase().split(' ')[0];
                                const next = e.target.checked
                                  ? [...current.filter((item) => !item.toLowerCase().includes(keyword)), cat]
                                  : current.filter((item) => !item.toLowerCase().includes(keyword));
                                setAssistanceCategories(next.join(', '));
                              }}
                              className="w-3.5 h-3.5 accent-[#16A6A1]"
                            />
                            <span>{cat}</span>
                          </label>
                        );
                      }
                    )}
                  </div>
                  <input
                    type="text"
                    value={assistanceCategories}
                    onChange={(e) => setAssistanceCategories(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 text-sm"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Station / Hub Location
                  </label>
                  <input
                    type="text"
                    value={currentLocation}
                    onChange={(e) => setCurrentLocation(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 text-sm"
                  />
                </div>
              </div>
              <button
                type="submit"
                className="px-5 py-2.5 rounded-lg bg-[#123B67] text-white text-sm font-semibold"
              >
                Save Helper Profile
              </button>
            </form>
          )}
        </main>
      </div>
    </div>
  );
};
