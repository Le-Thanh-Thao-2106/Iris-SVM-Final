import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Express, Request, RequestHandler } from 'express';

const origin = process.env.DA1_PUBLIC_ORIGIN || 'http://localhost:3000';
const portal = process.env.IDENTITY_CENTER_URL || 'https://thanhthao-identity-sso.onrender.com';
const authority = process.env.IDENTITY_API_URL || 'https://thanhthao-identity-sso.onrender.com';
const secret = process.env.DA1_IDENTITY_SECRET || '';
const supabase = process.env.IRIS_SUPABASE_URL || '';
const databaseKey = process.env.IRIS_SUPABASE_SERVICE_KEY || '';
const secure = new URL(origin).protocol === 'https:';
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const cookieOptions = { httpOnly: true, secure, sameSite: 'lax' as const, path: '/' };
const attemptCookie = 'iris_login';
const sessionCookie = 'iris_session';
const reauthCookie = 'iris_reauth';

type User = { id: string; name: string; role: 'USER' | 'ADMIN'; created_at: string };

const token = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest();
const hash = (value: string) => digest(value).toString('hex');

function readCookie(req: Request, key: string) {
  return req.headers.cookie?.split(';').map(value => value.trim())
    .find(value => value.startsWith(key + '='))?.slice(key.length + 1) || '';
}

function validToken(value: unknown): value is string {
  return typeof value === 'string' && tokenPattern.test(value);
}

function signedReauthTime(timestamp: string) {
  const signature = createHmac('sha256', secret).update('iris-logout:' + timestamp).digest('base64url');
  return timestamp + '.' + signature;
}

function reauthTime(req: Request) {
  const value = readCookie(req, reauthCookie);
  if (!/^\d{13}\.[A-Za-z0-9_-]{43}$/.test(value)) return 0;
  const timestamp = value.slice(0, 13);
  return timingSafeEqual(Buffer.from(value), Buffer.from(signedReauthTime(timestamp))) ? Number(timestamp) : 0;
}

export class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function database(path: string, init: RequestInit = {}) {
  if (!supabase || !databaseKey) throw new HttpError(503, 'Cơ sở dữ liệu Iris chưa được cấu hình.');
  const headers = new Headers(init.headers);
  headers.set('apikey', databaseKey);
  // Legacy service_role keys are JWTs. New secret keys use the apikey header.
  if (databaseKey.split('.').length === 3) headers.set('Authorization', 'Bearer ' + databaseKey);
  if (init.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(new URL('/rest/v1/' + path, supabase), {
    ...init, headers, signal: AbortSignal.timeout(12000), redirect: 'error',
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    const code = typeof error?.code === 'string' && /^[A-Z0-9]{5,8}$/.test(error.code) ? error.code : '';
    console.error('Iris database request failed:', init.method || 'GET', path.split('?')[0], response.status, code);
    throw new HttpError(503, 'Cơ sở dữ liệu Iris tạm thời không khả dụng.');
  }
  const body = await response.text();
  return body ? JSON.parse(body) : null;
}

export function rpc(name: string, body: object) {
  return database('rpc/' + name, { method: 'POST', body: JSON.stringify(body) });
}

export const route = (handler: RequestHandler): RequestHandler => (req, res, next) => {
  Promise.resolve().then(() => handler(req, res, next)).catch(next);
};

export function getUser(req: Request): User {
  return (req as Request & { irisUser: User }).irisUser;
}

export const requireUser = route(async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!['GET', 'HEAD'].includes(req.method) && req.get('Origin') !== origin) {
    throw new HttpError(403, 'Yêu cầu phải đến từ Iris-SVM.');
  }
  const session = readCookie(req, sessionCookie);
  if (!validToken(session)) throw new HttpError(401, 'Vui lòng đăng nhập qua Identity Center.');
  const user = await rpc('iris_session_user', { p_token_hash: hash(session) });
  if (!user) {
    res.clearCookie(sessionCookie, cookieOptions);
    throw new HttpError(401, 'Phiên Iris đã hết hạn.');
  }
  // Old local role values cannot elevate a session without a valid grant.
  user.role = 'USER';
  // Role hint signed by this backend and bound to the opaque session.
  const role = readCookie(req,'iris_access');
  if (role && secret.length >= 32) {
    const flags = role.slice(0,2);
    const expected = flags + createHmac('sha256',secret).update('access:'+session+':'+flags).digest('base64url');
    if (/^[01]{2}[A-Za-z0-9_-]{43}$/.test(role) && timingSafeEqual(Buffer.from(role),Buffer.from(expected))) {
      user.role = flags[0]==='1' ? 'ADMIN' : 'USER';
      user.site_owner = flags[1]==='1';
    }
  }
  (req as Request & { irisUser: User }).irisUser = user;
  next();
});

export const requireAdmin: RequestHandler = (req, res, next) => {
  if (getUser(req).role !== 'ADMIN') {
    return next(new HttpError(403, 'Thao tác này dành cho quản trị viên Iris.'));
  }
  next();
};

export function registerIdentity(app: Express) {
  app.use('/auth', (_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    next();
  });

  app.get('/auth/launch', route(async (req, res) => {
    if (secret.length < 32) throw new HttpError(503, 'Kết nối Identity Center cho DA1 chưa được cấu hình.');
    const state = token();
    const verifier = token();
    await rpc('iris_begin_login', { p_state_hash: hash(state), p_verifier: verifier });
    res.cookie(attemptCookie, state, { ...cookieOptions, maxAge: 600000 });
    const redirect = new URL('/', portal);
    redirect.search = new URLSearchParams({
      app: 'da1', state, code_challenge: digest(verifier).toString('base64url'), origin,
    }).toString();
    if (reauthTime(req)) redirect.searchParams.set('prompt', 'login');
    res.redirect(303, redirect.toString());
  }));

  app.post('/auth/exchange', route(async (req, res) => {
    if (req.get('Origin') !== origin) throw new HttpError(403, 'Yêu cầu phải đến từ Iris-SVM.');
    if (secret.length < 32) throw new HttpError(503, 'Kết nối Identity Center cho DA1 chưa được cấu hình.');
    const { code, state } = req.body || {};
    const pending = readCookie(req, attemptCookie);
    if (!validToken(code) || !validToken(state) || !validToken(pending)
        || !timingSafeEqual(Buffer.from(state), Buffer.from(pending))) {
      throw new HttpError(401, 'Yêu cầu đăng nhập Iris đã hết hạn hoặc không hợp lệ.');
    }
    const verifier = await rpc('iris_take_login', { p_state_hash: hash(state) });
    res.clearCookie(attemptCookie, cookieOptions);
    if (!validToken(verifier)) throw new HttpError(401, 'Yêu cầu đăng nhập Iris đã hết hạn.');

    const response = await fetch(new URL('/account/portal/da1/exchange', authority), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DA1-Client': secret },
      body: JSON.stringify({ code, verifier }),
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
    });
    if ([400, 401, 403, 422].includes(response.status)) {
      throw new HttpError(401, 'Identity Center không xác nhận mã đăng nhập.');
    }
    if (!response.ok) throw new HttpError(503, 'Identity Center tạm thời không khả dụng.');
    const profile = await response.json();
    const loggedOutAt = reauthTime(req);
    if (loggedOutAt && (!Number.isSafeInteger(profile.authenticated_at_ms)
        || profile.authenticated_at_ms <= loggedOutAt)) {
      throw new HttpError(401, 'Hãy quay lại Iris-SVM và nhập lại tài khoản, mật khẩu.');
    }
    const expires = Math.min(Number(profile.expires_at), Math.floor(Date.now() / 1000) + 8 * 3600);
    if (typeof profile.account_id !== 'string' || !uuidPattern.test(profile.account_id)
        || typeof profile.display_name !== 'string' || !profile.display_name.trim()
        || !Number.isFinite(expires) || expires <= Date.now() / 1000) {
      throw new HttpError(401, 'Phiên Identity Center không còn hiệu lực.');
    }
    const session = token();
    const previous = readCookie(req, sessionCookie);
    await rpc('iris_open_session', {
      p_account: profile.account_id,
      p_name: profile.display_name.trim().slice(0, 160),
      p_token_hash: hash(session),
      p_previous_hash: validToken(previous) ? hash(previous) : null,
      p_expires: new Date(expires * 1000).toISOString(),
    });
    if (typeof profile.app_admin === 'boolean') {
      const flags = (profile.app_admin ? '1':'0') + (profile.site_owner ? '1':'0');
      res.cookie('iris_access', flags+createHmac('sha256',secret).update('access:'+session+':'+flags).digest('base64url'),cookieOptions);
    }
    res.cookie(sessionCookie, session, cookieOptions);
    if (loggedOutAt) res.clearCookie(reauthCookie, cookieOptions);
    res.sendStatus(204);
  }));

  app.get('/auth/me', requireUser, (req, res) => res.json(getUser(req)));
  app.post('/auth/logout', route(async (req, res) => {
    if (req.get('Origin') !== origin) throw new HttpError(403, 'Yêu cầu phải đến từ Iris-SVM.');
    const session = readCookie(req, sessionCookie);
    if (validToken(session)) {
      await rpc('iris_close_session', { p_token_hash: hash(session) });
      res.cookie(reauthCookie, signedReauthTime(String(Date.now())), cookieOptions);
    }
    res.clearCookie("iris_access", cookieOptions).clearCookie(sessionCookie, cookieOptions).clearCookie(attemptCookie, cookieOptions).sendStatus(204);
  }));
}
