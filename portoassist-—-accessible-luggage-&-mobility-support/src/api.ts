let memoryToken: string | null = null;
let sessionExpiredHandler: (() => void) | null = null;

// Purge any legacy localStorage token from prior sessions
if (typeof window !== 'undefined') {
  try {
    window.localStorage.removeItem('portoassist_auth_token');
  } catch {
    // ignore storage restriction
  }
}

export function setSessionExpiredHandler(handler: (() => void) | null) {
  sessionExpiredHandler = handler;
}

export function getStoredToken(): string | null {
  return memoryToken;
}

export function setStoredToken(token: string | null) {
  memoryToken = token || null;
}

export async function apiRequest<T = any>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const token = getStoredToken();
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('X-Requested-With', 'XMLHttpRequest');
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(path, {
    ...options,
    credentials: 'include',
    headers,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (
      res.status === 401 &&
      !path.startsWith('/api/auth/login') &&
      !path.startsWith('/api/auth/register') &&
      !path.startsWith('/api/auth/me') &&
      !path.startsWith('/api/auth/voice-otp')
    ) {
      setStoredToken(null);
      sessionExpiredHandler?.();
    }
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export function connectRealtimeSocket(
  onMessage: (event: string, payload: any) => void
): WebSocket | null {
  try {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getStoredToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws${qs}`);

    ws.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(evt.data);
        if (parsed.event) {
          onMessage(parsed.event, parsed.payload);
        }
      } catch {
        // ignore malformed frames
      }
    };

    return ws;
  } catch {
    return null;
  }
}
