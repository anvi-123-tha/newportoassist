import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { db } from './db.ts';

function getTokenSecret(): string {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length >= 16) {
    return process.env.SESSION_SECRET.trim();
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  const existing = db
    .prepare('SELECT value FROM app_config WHERE key = ?')
    .get('session_signing_secret') as { value: string } | undefined;
  if (existing?.value) {
    return existing.value;
  }
  const generated = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT OR IGNORE INTO app_config (key, value) VALUES (?, ?)').run(
    'session_signing_secret',
    generated
  );
  const stored = db
    .prepare('SELECT value FROM app_config WHERE key = ?')
    .get('session_signing_secret') as { value: string } | undefined;
  return stored?.value || generated;
}

const TOKEN_SECRET = getTokenSecret();
export const SESSION_COOKIE_NAME = 'portoassist_session';
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7 days

export type UserRole = 'PASSENGER' | 'HELPER';

export interface AuthPayload {
  userId: number;
  email: string;
  role: UserRole;
  sid?: string;
  exp: number;
}

export interface AuthenticatedRequest extends Request {
  auth?: AuthPayload;
}

export function signToken(payload: Omit<AuthPayload, 'exp'>): string {
  const fullPayload: AuthPayload = {
    ...payload,
    exp: Date.now() + 1000 * SESSION_MAX_AGE_SECONDS,
  };
  const data = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function createUserSession(userId: number, email: string, role: UserRole): {
  sessionId: string;
  token: string;
} {
  const sessionId = crypto.randomBytes(24).toString('hex');
  db.prepare(
    `INSERT INTO user_sessions (session_id, user_id, role, is_active, last_seen_at, expires_at)
     VALUES (?, ?, ?, 1, datetime('now'), datetime('now', '+' || ? || ' seconds'))`
  ).run(sessionId, userId, role, SESSION_MAX_AGE_SECONDS);

  if (role === 'HELPER') {
    db.prepare(
      `UPDATE helpers SET is_online = 1, last_active_at = datetime('now') WHERE user_id = ?`
    ).run(userId);
  }

  const token = signToken({ userId, email, role, sid: sessionId });
  return { sessionId, token };
}

export function isSessionActive(payload: AuthPayload): boolean {
  if (!payload.sid) return false;
  const row = db
    .prepare(
      `SELECT session_id FROM user_sessions
       WHERE session_id = ? AND user_id = ? AND is_active = 1 AND expires_at > datetime('now')`
    )
    .get(payload.sid, payload.userId) as { session_id: string } | undefined;
  return Boolean(row);
}

export function revokeSessionByToken(token: string | null): { userId: number; role: UserRole } | null {
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload) return null;

  if (payload.sid) {
    db.prepare(`UPDATE user_sessions SET is_active = 0 WHERE session_id = ?`).run(payload.sid);
  } else {
    db.prepare(`UPDATE user_sessions SET is_active = 0 WHERE user_id = ?`).run(payload.userId);
  }

  if (payload.role === 'HELPER') {
    const remaining = db
      .prepare(
        `SELECT COUNT(*) as cnt FROM user_sessions
         WHERE user_id = ? AND is_active = 1 AND expires_at > datetime('now')`
      )
      .get(payload.userId) as { cnt: number };
    if (remaining.cnt === 0) {
      db.prepare(`UPDATE helpers SET is_online = 0 WHERE user_id = ?`).run(payload.userId);
    }
  }

  return { userId: payload.userId, role: payload.role };
}

export function verifyToken(token: string): AuthPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [data, sig] = parts;
    const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    const decoded = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as AuthPayload;
    if (decoded.exp < Date.now()) return null;
    return decoded;
  } catch {
    return null;
  }
}

export function parseCookieHeader(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    const key = pair.slice(0, eqIdx).trim();
    if (key === name) {
      return decodeURIComponent(pair.slice(eqIdx + 1).trim());
    }
  }
  return null;
}

export function extractTokenFromRequest(req: Request): {
  token: string;
  authenticatedViaCookie: boolean;
} {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    return { token: header.slice('Bearer '.length).trim(), authenticatedViaCookie: false };
  }
  const cookieToken = parseCookieHeader(req.headers.cookie, SESSION_COOKIE_NAME);
  if (cookieToken) {
    return { token: cookieToken, authenticatedViaCookie: true };
  }
  return { token: '', authenticatedViaCookie: false };
}

function isHttpsRequest(req: Request): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return req.secure || forwardedProto === 'https';
}

export function setSessionCookie(req: Request, res: Response, token: string) {
  const encoded = encodeURIComponent(token);
  if (isHttpsRequest(req)) {
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=${encoded}; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=None; Partitioned`
    );
  } else {
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=${encoded}; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax`
    );
  }
}

export function clearSessionCookie(req: Request, res: Response) {
  if (isHttpsRequest(req)) {
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`
    );
  } else {
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`
    );
  }
}

function passesCsrfCheck(req: Request): boolean {
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') {
    return true;
  }
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const originHost = new URL(origin).host;
    const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '');
    return Boolean(expectedHost) && originHost === expectedHost;
  } catch {
    return false;
  }
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const { token, authenticatedViaCookie } = extractTokenFromRequest(req);

  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  if (
    authenticatedViaCookie &&
    ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase()) &&
    !passesCsrfCheck(req)
  ) {
    res.status(403).json({ error: 'Request origin verification failed.' });
    return;
  }

  const payload = verifyToken(token);
  if (!payload || (payload.role !== 'PASSENGER' && payload.role !== 'HELPER')) {
    res.status(401).json({ error: 'Invalid or expired session token' });
    return;
  }

  if (!isSessionActive(payload)) {
    res.status(401).json({ error: 'Your login session has ended or expired. Please sign in again.' });
    return;
  }

  const userRow = db
    .prepare('SELECT id, role, COALESCE(account_status, \'ACTIVE\') as account_status FROM users WHERE id = ?')
    .get(payload.userId) as { id: number; role: string; account_status: string } | undefined;

  if (!userRow || (userRow.role !== 'PASSENGER' && userRow.role !== 'HELPER')) {
    res.status(401).json({ error: 'Account no longer exists or is unauthorized.' });
    return;
  }
  if (userRow.account_status === 'BLOCKED') {
    res.status(403).json({ error: 'This account has been blocked due to automated safety reports.' });
    return;
  }

  if (payload.sid) {
    db.prepare(`UPDATE user_sessions SET last_seen_at = datetime('now') WHERE session_id = ?`).run(payload.sid);
  }
  if (userRow.role === 'HELPER') {
    db.prepare(`UPDATE helpers SET is_online = 1, last_active_at = datetime('now') WHERE user_id = ?`).run(
      userRow.id
    );
  }

  req.auth = payload;
  next();
}

export function requireRole(...roles: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.auth) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!roles.includes(req.auth.role)) {
      res.status(403).json({ error: `Access denied for role ${req.auth.role}` });
      return;
    }
    next();
  };
}
