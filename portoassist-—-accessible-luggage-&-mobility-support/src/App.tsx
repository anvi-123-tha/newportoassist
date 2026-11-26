import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Mic, X } from 'lucide-react';
import {
  apiRequest,
  connectRealtimeSocket,
  setSessionExpiredHandler,
  setStoredToken,
} from './api';
import { AuthPage } from './components/AuthPage';
import { BookingPage } from './components/BookingPage';
import { CancellationModal } from './components/CancellationModal';
import { HelperDashboard } from './components/HelperDashboard';
import { HomePage } from './components/HomePage';
import { Navbar } from './components/Navbar';
import { PassengerDashboard } from './components/PassengerDashboard';
import { TrackingMap } from './components/TrackingMap';
import { VoiceAssistant, type VoiceAction } from './components/VoiceAssistant';
import type {
  AppRoute,
  BookingRecord,
  Language,
  NotificationItem,
  UserProfile,
  UserRole,
} from './types';

export default function App() {
  const [route, setRoute] = useState<AppRoute>('home');
  const [authRole, setAuthRole] = useState<UserRole>('PASSENGER');
  const [user, setUser] = useState<UserProfile | null>(null);
  const [authReady, setAuthReady] = useState(false);

  const [language, setLanguage] = useState<Language>('en');
  const [largeText, setLargeText] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [authSuccessBanner, setAuthSuccessBanner] = useState<string | null>(null);
  const [authPrefillEmail, setAuthPrefillEmail] = useState('');
  const [authInfoMessage, setAuthInfoMessage] = useState('');
  const [mapsQuotaExceeded, setMapsQuotaExceeded] = useState(false);

  const [bookings, setBookings] = useState<BookingRecord[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [selectedBookingId, setSelectedBookingId] = useState<number | null>(null);
  const [helpersVersion, setHelpersVersion] = useState(0);
  const [liveBookingNotice, setLiveBookingNotice] = useState<string | null>(null);
  const [trackCancelBooking, setTrackCancelBooking] = useState<BookingRecord | null>(null);
  const [passengerTab, setPassengerTab] = useState<
    'overview' | 'bookings' | 'helpers' | 'track' | 'fare' | 'notifications' | 'history' | 'payments' | 'profile' | 'support'
  >('overview');

  const handleLanguageChange = (lang: Language) => {
    setLanguage(lang);
    localStorage.setItem('portoassist_lang', lang);
  };

  useEffect(() => {
    document.documentElement.classList.toggle('large-text', largeText);
  }, [largeText]);

  useEffect(() => {
    const onQuotaExceeded = () => setMapsQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', onQuotaExceeded);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuotaExceeded);
  }, []);

  useEffect(() => {
    const onShortcut = (e: KeyboardEvent) => {
      if (e.altKey && e.key.toLowerCase() === 'v' && user?.role !== 'HELPER') {
        e.preventDefault();
        setVoiceOpen(true);
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [user?.role]);

  // Strict RBAC route protection: always redirect unauthorized or already-signed-in auth routes
  useEffect(() => {
    if (!authReady) return;
    if (
      !user &&
      (route === 'passenger-dashboard' ||
        route === 'helper-dashboard' ||
        route === 'book' ||
        route === 'track')
    ) {
      setAuthRole(route === 'helper-dashboard' ? 'HELPER' : 'PASSENGER');
      if (route === 'book' || route === 'track') {
        setAuthInfoMessage('Please log in as a Passenger to book assistance or find helpers.');
      }
      setRoute('login');
      return;
    }
    if (user && (route === 'login' || route === 'register')) {
      setRoute(user.role === 'HELPER' ? 'helper-dashboard' : 'passenger-dashboard');
      return;
    }
    if (user?.role === 'PASSENGER' && route === 'helper-dashboard') {
      setRoute('passenger-dashboard');
      return;
    }
    if (
      user?.role === 'HELPER' &&
      (route === 'passenger-dashboard' || route === 'book' || route === 'track')
    ) {
      setVoiceOpen(false);
      setRoute('helper-dashboard');
    }
  }, [authReady, user, route]);

  const fetchUserScopedData = useCallback(async (activeUser: UserProfile | null) => {
    if (!activeUser) {
      setBookings([]);
      setNotifications([]);
      return;
    }
    try {
      const [bRes, nRes] = await Promise.all([
        apiRequest<{ bookings: BookingRecord[] }>('/api/bookings'),
        apiRequest<{ notifications: NotificationItem[] }>('/api/notifications'),
      ]);
      setBookings(bRes.bookings);
      setNotifications(nRes.notifications);
      if (bRes.bookings.length > 0) {
        setSelectedBookingId((prev) => prev || bRes.bookings[0].id);
      }
    } catch {
      // ignore if token expired
    }
  }, []);

  // Restore session on mount via HttpOnly session cookie
  useEffect(() => {
    apiRequest<{ user: UserProfile; token?: string }>('/api/auth/me')
      .then((res) => {
        if (res.token) {
          setStoredToken(res.token);
        }
        setUser(res.user);
        return fetchUserScopedData(res.user);
      })
      .catch(() => {
        setStoredToken(null);
        setUser(null);
      })
      .finally(() => {
        setAuthReady(true);
      });
  }, [fetchUserScopedData]);

  // Redirect to the user's role-specific login page if the active session expires
  useEffect(() => {
    setSessionExpiredHandler(() => {
      setUser((prevUser) => {
        if (prevUser) {
          setAuthRole(prevUser.role);
          setAuthInfoMessage('Your session has expired. Please log in again.');
          setRoute('login');
        }
        return null;
      });
      setBookings([]);
      setNotifications([]);
    });
    return () => setSessionExpiredHandler(null);
  }, []);

  // Real-time WebSocket connection for booking, availability, and helper location updates
  useEffect(() => {
    if (!user) return;
    const ws = connectRealtimeSocket((event, payload) => {
      if (event === 'booking:created' || event === 'booking:updated') {
        fetchUserScopedData(user);
        setHelpersVersion((v) => v + 1);
        if (event === 'booking:updated' && payload?.booking_code && payload?.status) {
          if (payload.status === 'Helper Accepted') {
            setLiveBookingNotice(
              `Your booking has been accepted! (${payload.booking_code}${
                payload.assignment?.helper_name ? ` — ${payload.assignment.helper_name}` : ''
              })`
            );
          } else if (payload.status === 'Helper Arrived') {
            setLiveBookingNotice(
              `Helper has arrived at your pickup location! (${payload.booking_code})`
            );
          } else if (payload.status === 'Booking Cancelled') {
            setLiveBookingNotice(
              `Booking ${payload.booking_code} was cancelled.${
                payload.cancellation_reason ? ` Reason: ${payload.cancellation_reason}` : ''
              }`
            );
          } else if (!payload.assignment && payload.status === 'Searching for Helper') {
            setLiveBookingNotice(
              `Sorry, no available helpers were found near your pickup location. Please try again later. (${payload.booking_code})`
            );
          } else if (payload.assignment?.status === 'PENDING' && payload.status === 'Helper Assigned') {
            setLiveBookingNotice(
              `Your Helper Has Been Selected! ${payload.assignment.helper_name} matched to ${payload.booking_code} — Waiting for confirmation.`
            );
          } else {
            setLiveBookingNotice(
              `Booking ${payload.booking_code} updated: ${payload.status}${
                payload.assignment?.helper_name ? ` (${payload.assignment.helper_name})` : ''
              }`
            );
          }
        }
      } else if (event === 'helpers:updated') {
        setHelpersVersion((v) => v + 1);
      } else if (event === 'helper:location' && payload?.bookingId) {
        setBookings((prev) =>
          prev.map((b) =>
            b.id === payload.bookingId && b.assignment
              ? {
                  ...b,
                  assignment: {
                    ...b.assignment,
                    helper_lat: payload.lat,
                    helper_lng: payload.lng,
                    distance_km: payload.distanceKm,
                    eta_minutes: payload.etaMinutes,
                    helper_location: payload.locationLabel,
                  },
                }
              : b
          )
        );
      } else if (event === 'notification:new' && payload) {
        setNotifications((prev) => [payload, ...prev]);
      }
    });
    return () => {
      ws?.close();
    };
  }, [user, fetchUserScopedData]);

  const navigate = (targetRoute: AppRoute, anchorId?: string) => {
    let resolvedRoute: AppRoute = targetRoute;
    if (user && (targetRoute === 'login' || targetRoute === 'register')) {
      resolvedRoute = user.role === 'HELPER' ? 'helper-dashboard' : 'passenger-dashboard';
    } else if (targetRoute === 'passenger-dashboard') {
      if (!user) {
        setAuthRole('PASSENGER');
        resolvedRoute = 'login';
      } else if (user.role !== 'PASSENGER') {
        resolvedRoute = 'helper-dashboard';
      }
    } else if (targetRoute === 'helper-dashboard') {
      if (!user) {
        setAuthRole('HELPER');
        resolvedRoute = 'login';
      } else if (user.role !== 'HELPER') {
        resolvedRoute = 'passenger-dashboard';
      }
    } else if (targetRoute === 'book' || targetRoute === 'track') {
      if (!user) {
        setAuthRole('PASSENGER');
        setAuthInfoMessage('Please log in as a Passenger to book assistance or find helpers.');
        resolvedRoute = 'login';
      } else if (user.role === 'HELPER') {
        resolvedRoute = 'helper-dashboard';
      }
    }

    setRoute(resolvedRoute);
    if (anchorId && resolvedRoute === 'home') {
      setTimeout(() => {
        const el = document.getElementById(anchorId);
        el?.scrollIntoView({ behavior: 'smooth' });
      }, 60);
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const navigateAuth = (mode: 'login' | 'register', role: UserRole) => {
    if (user) {
      navigate(user.role === 'HELPER' ? 'helper-dashboard' : 'passenger-dashboard');
      return;
    }
    setAuthRole(role);
    setAuthPrefillEmail('');
    setAuthInfoMessage('');
    navigate(mode);
  };

  const handleRegistrationComplete = (
    role: UserRole,
    registeredEmail: string,
    successMessage: string
  ) => {
    setAuthRole(role);
    setAuthPrefillEmail(registeredEmail);
    setAuthInfoMessage(successMessage);
    setRoute('login');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleAuthSuccess = async (
    loggedUser: UserProfile,
    redirectRoute: AppRoute,
    successMessage?: string
  ) => {
    setUser(loggedUser);
    setAuthPrefillEmail('');
    setAuthInfoMessage('');
    setAuthSuccessBanner(successMessage || null);
    await fetchUserScopedData(loggedUser);
    navigate(redirectRoute);
  };

  const handleLogout = async () => {
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear local client state even if request fails
    }
    setStoredToken(null);
    setUser(null);
    setAuthSuccessBanner(null);
    setAuthPrefillEmail('');
    setAuthInfoMessage('');
    setBookings([]);
    setNotifications([]);
    navigate('home');
  };

  const handleBookingCreated = async (newBooking: BookingRecord) => {
    setSelectedBookingId(newBooking.id);
    if (user) {
      await fetchUserScopedData(user);
      setPassengerTab('track');
      navigate('passenger-dashboard');
    }
  };

  const handleVoiceAction = async (action: VoiceAction): Promise<string> => {
    if (action === 'BOOK_HELPER') {
      setVoiceOpen(false);
      navigate('book');
      return 'Opened the Book Assistance form.';
    }
    if (action === 'SHOW_FARE') {
      setVoiceOpen(false);
      navigate('book');
      return 'Showing the transparent fare estimator.';
    }
    if (action === 'CONTACT_SUPPORT') {
      setVoiceOpen(false);
      if (user?.role === 'PASSENGER') {
        setPassengerTab('support');
        navigate('passenger-dashboard');
        return 'Opened Help and Support in your passenger dashboard.';
      }
      navigate('home', 'contact-section');
      return 'Scrolled to the 24/7 contact support form.';
    }
    if (action === 'SHOW_BOOKINGS') {
      setVoiceOpen(false);
      if (!user) {
        navigate('login');
        return 'Please sign in to view your bookings.';
      }
      if (user.role === 'PASSENGER') {
        setPassengerTab('bookings');
        navigate('passenger-dashboard');
      } else {
        navigate('helper-dashboard');
      }
      return `Showing your ${bookings.length} bookings.`;
    }
    if (action === 'TRACK_HELPER') {
      if (!user) {
        return 'Please sign in to track your helper.';
      }
      navigate('track');
      return 'Opened live Google Maps helper tracking.';
    }
    if (action === 'CANCEL_BOOKING') {
      const active = bookings.find(
        (b) => b.status !== 'Assistance Completed' && b.status !== 'Booking Cancelled'
      );
      if (!active) {
        return 'You have no active booking to cancel.';
      }
      setVoiceOpen(false);
      setSelectedBookingId(active.id);
      setTrackCancelBooking(active);
      navigate('track');
      return `Opened cancellation details for booking ${active.booking_code}.`;
    }
    return 'Done.';
  };

  const activeTrackBooking =
    bookings.find((b) => b.id === selectedBookingId) ||
    bookings.find((b) => b.status !== 'Assistance Completed' && b.status !== 'Booking Cancelled') ||
    bookings[0] ||
    null;

  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-white text-[#123B67] font-display font-semibold">
        Loading PortoAssist...
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-white text-slate-800">
      {mapsQuotaExceeded && (
        <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm">
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
        </div>
      )}

      <Navbar
        route={route}
        onNavigate={navigate}
        onNavigateAuth={navigateAuth}
        user={user}
        onLogout={handleLogout}
        language={language}
        onChangeLanguage={handleLanguageChange}
        largeText={largeText}
        onToggleLargeText={() => setLargeText((p) => !p)}
        onOpenVoice={() => setVoiceOpen(true)}
      />

      <div className="flex-1">
        {route === 'home' && (
          <HomePage
            language={language}
            user={user}
            helpersVersion={helpersVersion}
            onNavigate={navigate}
            onNavigateAuth={navigateAuth}
            onOpenVoice={() => setVoiceOpen(true)}
          />
        )}

        {(route === 'login' || route === 'register') && (
          <AuthPage
            initialMode={route}
            initialRole={authRole}
            initialEmail={authPrefillEmail}
            initialInfo={authInfoMessage}
            onAuthSuccess={handleAuthSuccess}
            onRegistrationComplete={handleRegistrationComplete}
          />
        )}

        {route === 'book' && user?.role === 'PASSENGER' && (
          <BookingPage
            language={language}
            user={user}
            helpersVersion={helpersVersion}
            onRequireLogin={() => navigate('login')}
            onBookingCreated={handleBookingCreated}
            onNavigate={navigate}
          />
        )}

        {route === 'track' && user?.role === 'PASSENGER' && (
          <div className="bg-[#F5F8FC] min-h-[calc(100vh-140px)] py-8 px-4 sm:px-6">
            <div className="max-w-6xl mx-auto space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4 pa-card p-5">
                <div>
                  <h1 className="font-display text-2xl font-bold text-[#0B2545]">
                    Live Helper &amp; Handover Tracking
                  </h1>
                  <p className="text-sm text-[#526174]">
                    Real-time Google Maps tracking and OTP verification status
                  </p>
                </div>
                {bookings.length > 0 && (
                  <select
                    value={activeTrackBooking?.id || ''}
                    onChange={(e) => setSelectedBookingId(Number(e.target.value))}
                    className="px-3 py-2 rounded-lg border border-slate-300 text-sm text-[#0B2545] bg-white focus:border-[#16A6A1] focus:outline-none"
                  >
                    {bookings.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.booking_code} — {b.pickup_location}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {activeTrackBooking ? (
                <TrackingMap
                  booking={activeTrackBooking}
                  language={language}
                  showOtpPanel={true}
                  onRetryMatch={async () => {
                    await apiRequest(`/api/bookings/${activeTrackBooking.id}/retry-match`, { method: 'POST' });
                    if (user) await fetchUserScopedData(user);
                  }}
                  onRequestCancel={(b) => setTrackCancelBooking(b)}
                  onApproveFareRevision={async (bookingId, approve) => {
                    await apiRequest(`/api/bookings/${bookingId}/approve-fare`, {
                      method: 'POST',
                      body: JSON.stringify({ approve }),
                    });
                    if (user) await fetchUserScopedData(user);
                  }}
                />
              ) : (
                <div className="pa-card p-8 text-center space-y-3">
                  <p className="text-[#526174]">No active bookings available to track.</p>
                  <button
                    type="button"
                    onClick={() => navigate('book')}
                    className="px-5 py-2.5 rounded-lg bg-[#123B67] hover:bg-[#0B2545] text-white text-sm font-semibold transition-colors"
                  >
                    Book Assistance Now
                  </button>
                </div>
              )}

              <CancellationModal
                booking={trackCancelBooking}
                onClose={() => setTrackCancelBooking(null)}
                onCancelled={async (updated) => {
                  setTrackCancelBooking(null);
                  setLiveBookingNotice(`Booking ${updated.booking_code} cancelled.`);
                  if (user) await fetchUserScopedData(user);
                }}
              />
            </div>
          </div>
        )}

        {route === 'passenger-dashboard' &&
          (user?.role === 'PASSENGER' ? (
            <>
              {authSuccessBanner && (
                <div className="bg-emerald-50 border-b border-emerald-200 px-4 sm:px-6 py-3">
                  <div className="max-w-7xl mx-auto flex items-center justify-between gap-3 text-emerald-900">
                    <div className="flex items-center gap-2 text-sm font-semibold">
                      <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                      <span>{authSuccessBanner}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setAuthSuccessBanner(null)}
                      className="p-1 rounded-md text-emerald-800 hover:bg-emerald-100"
                      aria-label="Dismiss notification"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}
              {liveBookingNotice && (
                <div className="bg-[#EAF4FF] border-b border-blue-200 px-4 sm:px-6 py-2.5">
                  <div className="max-w-7xl mx-auto flex items-center justify-between gap-3 text-[#0B2545]">
                    <span className="text-xs sm:text-sm font-semibold">{liveBookingNotice}</span>
                    <button
                      type="button"
                      onClick={() => setLiveBookingNotice(null)}
                      className="p-1 rounded-md text-[#123B67] hover:bg-blue-100"
                      aria-label="Dismiss live update"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}
              <PassengerDashboard
                user={user}
                language={language}
                bookings={bookings}
                notifications={notifications}
                helpersVersion={helpersVersion}
                initialTab={passengerTab}
                selectedBookingId={selectedBookingId}
                onSelectBookingId={setSelectedBookingId}
                onRefreshData={() => fetchUserScopedData(user)}
                onUserUpdated={setUser}
                onNavigate={navigate}
                onOpenVoice={() => setVoiceOpen(true)}
                onLogout={handleLogout}
              />
            </>
          ) : (
            <div className="max-w-xl mx-auto my-12 bg-white border border-slate-200 rounded-xl p-8 text-center space-y-4">
              <h2 className="font-display text-xl font-bold text-[#123B67]">
                Passenger Access Required
              </h2>
              <p className="text-sm text-slate-600">
                {user?.role === 'HELPER'
                  ? 'You are signed in as a Helper and cannot access the Passenger Dashboard.'
                  : 'Please sign in with a Passenger account to access the Passenger Dashboard.'}
              </p>
              <button
                type="button"
                onClick={() => navigate(user?.role === 'HELPER' ? 'helper-dashboard' : 'login')}
                className="px-5 py-2.5 rounded-lg bg-[#123B67] text-white text-sm font-semibold"
              >
                {user?.role === 'HELPER' ? 'Go to Helper Dashboard' : 'Sign In'}
              </button>
            </div>
          ))}

        {route === 'helper-dashboard' &&
          (user?.role === 'HELPER' ? (
            <>
              {authSuccessBanner && (
                <div className="bg-emerald-50 border-b border-emerald-200 px-4 sm:px-6 py-3">
                  <div className="max-w-7xl mx-auto flex items-center justify-between gap-3 text-emerald-900">
                    <div className="flex items-center gap-2 text-sm font-semibold">
                      <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
                      <span>{authSuccessBanner}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setAuthSuccessBanner(null)}
                      className="p-1 rounded-md text-emerald-800 hover:bg-emerald-100"
                      aria-label="Dismiss notification"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              )}
              <HelperDashboard
                user={user}
                language={language}
                bookings={bookings}
                notifications={notifications}
                onRefreshData={() => fetchUserScopedData(user)}
                onUserUpdated={setUser}
                onLogout={handleLogout}
              />
            </>
          ) : (
            <div className="max-w-xl mx-auto my-12 bg-white border border-slate-200 rounded-xl p-8 text-center space-y-4">
              <h2 className="font-display text-xl font-bold text-[#123B67]">
                Helper Access Required
              </h2>
              <p className="text-sm text-slate-600">
                {user?.role === 'PASSENGER'
                  ? 'You are signed in as a Passenger and cannot access the Helper Dashboard.'
                  : 'Please sign in with a Helper account to access the Helper Dashboard.'}
              </p>
              <button
                type="button"
                onClick={() => navigate(user?.role === 'PASSENGER' ? 'passenger-dashboard' : 'login')}
                className="px-5 py-2.5 rounded-lg bg-[#123B67] text-white text-sm font-semibold"
              >
                {user?.role === 'PASSENGER' ? 'Go to Passenger Dashboard' : 'Sign In'}
              </button>
            </div>
          ))}
      </div>

      {/* Single Shared Accessible AI Voice Assistant (Guests & Passengers only) */}
      {user?.role !== 'HELPER' && (
        <>
          <div className="fixed bottom-5 right-5 z-30">
            <button
              type="button"
              onClick={() => setVoiceOpen(true)}
              className="inline-flex items-center gap-2.5 px-5 py-3 rounded-full bg-[#123B67] hover:bg-[#0B2545] text-white border-2 border-white shadow-[0_12px_28px_-6px_rgba(11,37,69,0.45)] font-bold text-sm transition-all duration-200 hover:-translate-y-0.5 focus-visible:outline-4 focus-visible:outline-[#16A6A1]"
              aria-label="Start Voice Assistant (Alt+V)"
            >
              <Mic className="w-5 h-5 text-[#16A6A1]" />
              <span>Start Voice Assistant</span>
            </button>
          </div>

          <VoiceAssistant
            open={voiceOpen}
            onClose={() => setVoiceOpen(false)}
            onReturnHome={() => {
              setVoiceOpen(false);
              navigate('home');
            }}
            language={language}
            onChangeLanguage={handleLanguageChange}
            user={user}
            bookings={bookings}
            onVoiceAuthSuccess={(loggedUser) => {
              setUser(loggedUser);
              void fetchUserScopedData(loggedUser);
              navigate(loggedUser.role === 'HELPER' ? 'helper-dashboard' : 'passenger-dashboard');
            }}
            onVoiceLogout={() => {
              void handleLogout();
            }}
            onExecuteAction={handleVoiceAction}
            onVoiceBookingCompleted={(newBooking) => {
              setSelectedBookingId(newBooking.id);
              if (user) {
                void fetchUserScopedData(user);
              } else {
                setBookings((prev) => [newBooking, ...prev]);
              }
            }}
            onBookingCancelled={() => {
              if (user) {
                void fetchUserScopedData(user);
              }
            }}
          />
        </>
      )}
    </div>
  );
}
