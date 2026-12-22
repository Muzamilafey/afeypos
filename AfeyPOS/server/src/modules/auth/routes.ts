import { Router } from 'express';
import { supervisorCoversBranch, userPermissions } from '../../lib/access.js';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { CASHIER_PAGE_OPTIONS, isPlainCashier, mergeCheckoutRules, NAVIGATION, navigationFor, type Permission } from '@afeypos/shared';
import { AttendanceRecord, BiometricTemplate, Session, Till, User, IdempotencyRecord } from '../../models/index.js';
import { authenticateCard } from '../staff/cards.js';
import { idParam, objectId, parse } from '../../http/validate.js';
import { authenticate, signedIn, signShortToken, verifyShortToken } from '../../http/auth.js';
import { decrypt, encrypt, generateTotpSecret, hashPassword, pinLookupHash, verifyPassword, verifyTotp } from '../../lib/crypto.js';
import { AppError, badRequest, forbidden, notFound, unauthorized } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { env } from '../../config/env.js';
import { notify } from '../notifications/service.js';
import { passwordSchema } from '../tenants/provisioning.js';
import { lastEffectiveAttendanceKind } from '../hr/payroll.js';
import {
  REFRESH_COOKIE, checkCredentials, clearRefreshCookie, consumeAuthToken, createAuthToken, issueSession,
  revokeAllSessions, revokeSession, rotateRefresh, setRefreshCookie,
} from './service.js';

export const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: () => (env().NODE_ENV === 'test' ? 100_000 : env().AUTH_RATE_LIMIT), standardHeaders: 'draft-7', legacyHeaders: false, message: { error: { code: 'RATE_LIMITED', message: 'Too many attempts, please try again later' } } });

const router = Router();

// "email" also takes a username.
const loginSchema = z.object({ email: z.string().trim().toLowerCase().min(3).max(200), password: z.string().min(1).max(200) });
/** A user by email or username (anything with an @ is an email). */
export const userByLogin = (login: string) => User.findOne(login.includes('@') ? { email: login } : { username: login });

router.post('/login', authLimiter, async (req, res) => {
  const body = parse(loginSchema, req.body);
  const user = await userByLogin(body.email);
  const u = await checkCredentials(User, user, body.password);
  if (u.twoFactor?.enabled) {
    const mfaToken = signShortToken({ sub: String(u._id), tid: String(req.tenant!._id) }, 'mfa', 300);
    res.json({ mfaRequired: true, mfaToken });
    return;
  }
  const s = await issueSession({ userType: 'tenant', userId: u._id, tenantId: req.tenant!._id, req });
  await audit(req, { action: 'auth.login', entity: 'User', entityId: u._id, details: { method: 'password' } });
  setRefreshCookie(res, REFRESH_COOKIE, s.refreshToken);
  res.json({ accessToken: s.accessToken, expiresIn: s.expiresIn });
});

router.post('/mfa', authLimiter, async (req, res) => {
  const body = parse(z.object({ mfaToken: z.string(), code: z.string().trim() }), req.body);
  const claims = verifyShortToken<{ sub: string; tid: string }>(body.mfaToken, 'mfa');
  if (claims.tid !== String(req.tenant!._id)) throw unauthorized();
  const u = await User.findOne({ _id: claims.sub, status: 'active' });
  if (!u?.twoFactor?.enabled || !u.twoFactor.secretEnc) throw unauthorized();
  if (!verifyTotp(decrypt(u.twoFactor.secretEnc, String(u._id)), body.code)) throw unauthorized('Invalid verification code');
  const s = await issueSession({ userType: 'tenant', userId: u._id, tenantId: req.tenant!._id, req });
  await audit(req, { action: 'auth.login', entity: 'User', entityId: u._id, details: { method: 'password+totp' } });
  setRefreshCookie(res, REFRESH_COOKIE, s.refreshToken);
  res.json({ accessToken: s.accessToken, expiresIn: s.expiresIn });
});

/** Quick PIN sign-in for cashiers on a shared till. PIN users cannot have 2FA bypassed: users with 2FA must use password. */
router.post('/pin-login', authLimiter, async (req, res) => {
  const body = parse(z.object({ email: z.string().trim().toLowerCase().min(3).max(200).optional(), pin: z.string().regex(/^\d{4,8}$/) }), req.body);
  const lookupHash = pinLookupHash(String(req.tenant!._id), body.pin);
  const u = body.email
    ? await userByLogin(body.email).where({ status: 'active' })
    : await User.findOne({ pinLookupHash: lookupHash, status: 'active' });
  if (u?.lockedUntil && u.lockedUntil > new Date()) throw new AppError(423, 'ACCOUNT_LOCKED', 'Account temporarily locked');
  if (!u || !u.pinHash || u.twoFactor?.enabled || !(await verifyPassword(body.pin, u.pinHash))) {
    if (u) {
      const failed = (u.failedLogins ?? 0) + 1;
      await User.updateOne({ _id: u._id }, { $set: { failedLogins: failed, ...(failed >= 5 ? { lockedUntil: new Date(Date.now() + 15 * 60_000) } : {}) } });
    } else if (!body.email) await verifyPassword(body.pin, undefined);
    throw unauthorized(body.email ? 'Invalid email or PIN' : 'Invalid PIN. Ask a manager to set a unique PIN if this is an existing account.');
  }
  if (body.email) {
    // Let existing email+PIN logins populate the keyed index for later PIN-only logins.
    try { await User.updateOne({ _id: u._id, pinHash: u.pinHash, pinLookupHash: { $exists: false } }, { $set: { pinLookupHash: lookupHash } }); }
    catch (err: any) { if (err?.code !== 11000) throw err; }
  }
  await User.updateOne({ _id: u._id }, { $set: { failedLogins: 0, lastLoginAt: new Date() } });
  const s = await issueSession({ userType: 'tenant', userId: u._id, tenantId: req.tenant!._id, req, expiresAt: new Date(Date.now() + 16 * 3600_000) });
  await audit(req, { action: 'auth.login', entity: 'User', entityId: u._id, details: { method: 'pin' } });
  setRefreshCookie(res, REFRESH_COOKIE, s.refreshToken);
  res.json({ accessToken: s.accessToken, expiresIn: s.expiresIn });
});

/** Staff card sign-in: scan the card barcode, then the PIN (unless the business allows card only). */
router.post('/card-login', authLimiter, async (req, res) => {
  const body = parse(z.object({ code: z.string().trim().min(4).max(40) }).passthrough(), req.body);
  const u = await authenticateCard(req, body.code);
  if (u.twoFactor?.enabled) throw new AppError(403, 'TWO_FACTOR_REQUIRED', 'This account uses two-step verification; sign in with email and password');
  await User.updateOne({ _id: u._id }, { $set: { failedLogins: 0, lastLoginAt: new Date() } });
  const s = await issueSession({ userType: 'tenant', userId: u._id, tenantId: req.tenant!._id, req, expiresAt: new Date(Date.now() + 16 * 3600_000) });
  await audit(req, { action: 'auth.login', entity: 'User', entityId: u._id, details: { method: 'card' } });
  setRefreshCookie(res, REFRESH_COOKIE, s.refreshToken);
  res.json({ accessToken: s.accessToken, expiresIn: s.expiresIn });
});

/** Clock in / out at the till with the staff card (the fingerprint equivalent goes through the device bridge). */
router.post('/clock', authLimiter, async (req, res) => {
  const body = parse(z.object({ code: z.string().trim().min(4).max(40), branchId: z.string().regex(/^[a-f0-9]{24}$/).optional() }).passthrough(), req.body);
  const u = await authenticateCard(req, body.code);
  await User.updateOne({ _id: u._id }, { $set: { failedLogins: 0 } });
  const rec = await clockInOut(u._id, 'card', { branchId: body.branchId });
  res.json({ data: { name: u.name, kind: rec.kind, at: rec.at } });
});

router.post('/refresh', async (req, res) => {
  const s = await rotateRefresh(req.cookies?.[REFRESH_COOKIE], req.tenant!._id);
  setRefreshCookie(res, REFRESH_COOKIE, s.refreshToken);
  res.json({ accessToken: s.accessToken, expiresIn: s.expiresIn });
});

router.post('/logout', async (req, res) => {
  const raw = req.cookies?.[REFRESH_COOKIE] as string | undefined;
  const sid = raw?.split('.')[0];
  if (sid && /^[a-f0-9]{24}$/.test(sid)) await revokeSession(sid, 'logout');
  clearRefreshCookie(res, REFRESH_COOKIE);
  res.json({ ok: true });
});

/**
 * Manager override: a supervisor authorises a restricted action on the cashier's screen.
 * Returns a single-use token valid for 2 minutes carrying the approved permission.
 */
// Any signed-in cashier may ask; the supervisor's own permissions decide.
router.post('/override', authLimiter, authenticate, signedIn('asks a supervisor to approve'), async (req, res) => {
  const body = parse(
    z.object({ email: z.string().trim().toLowerCase().min(3).max(200).optional(), cardCode: z.string().trim().max(40).optional(), password: z.string().optional(), pin: z.string().optional(), permission: z.string(), tillId: objectId.optional() }),
    req.body,
  );
  let sup;
  if (body.cardCode) {
    // Scanning the supervisor's card is the approval: no PIN. The card code is long and random, and each
    // approval is single use, limited to the supervisor's permissions and branches, and audited.
    sup = await authenticateCard(req, body.cardCode).catch(() => null);
    if (!sup) throw unauthorized('Supervisor card is not recognised');
  } else {
    sup = body.email ? await userByLogin(body.email).where({ status: 'active' }) : null;
    // One box for "PIN or password": either may match.
    const secretOk = sup && ((body.password ? await verifyPassword(body.password, sup.passwordHash) : false) || (body.pin && sup.pinHash ? await verifyPassword(body.pin, sup.pinHash) : false));
    if (!sup || !secretOk) throw unauthorized('Supervisor credentials are invalid');
  }
  // Same effective permissions as a sign-in: custom roles count and per-user denials apply.
  if (!(await userPermissions(sup)).has(body.permission as Permission)) throw forbidden('Supervisor lacks the required permission');
  const till = body.tillId ? await Till.findById(body.tillId, { branchId: 1 }).lean() : null;
  if (body.tillId && !till) throw notFound('Till');
  const requester = await User.findById(req.auth!.userId, { branchIds: 1 }).lean();
  if (!supervisorCoversBranch(sup, { branchId: till?.branchId, requester })) throw forbidden('This supervisor does not work at this branch');
  const token = signShortToken({ sub: String(sup._id), tid: String(req.tenant!._id), perm: body.permission, for: String(req.auth!.userId), jti: crypto.randomUUID() }, 'override', 120);
  await audit(req, { action: 'auth.override_granted', entity: 'User', entityId: sup._id, details: { permission: body.permission, forUser: String(req.auth!.userId) } });
  res.json({ overrideToken: token, supervisor: { id: sup._id, name: sup.name } });
});

/**
 * Unlocks a till that locked itself after a while unused: only the signed-in user's own PIN, password or staff
 * card does. Someone else must sign in instead (Switch user), so sales stay with the right cashier.
 */
router.post('/unlock', authLimiter, authenticate, signedIn('unlocks the till'), async (req, res) => {
  const body = parse(z.object({ secret: z.string().max(200).optional(), cardCode: z.string().trim().max(40).optional(), loginToken: z.string().max(2000).optional() }).refine((b) => b.secret || b.cardCode || b.loginToken, 'Enter your PIN or password, scan your card, or use your fingerprint'), req.body);
  const me = await User.findById(req.auth!.userId).select('+passwordHash +pinHash').where({ status: 'active' });
  if (!me) throw unauthorized();
  let ok = false;
  let by = 'pin/password';
  if (body.loginToken) {
    // A fingerprint verified through /biometrics/verify; it must be the same locked person.
    by = 'fingerprint';
    const c = verifyShortToken<{ sub: string; tid: string; jti: string }>(body.loginToken, 'bio-login');
    ok = Boolean(c && c.sub === String(me._id) && c.tid === String(req.tenant!._id));
  } else if (body.cardCode) {
    const holder = await authenticateCard(req, body.cardCode).catch(() => null);
    ok = Boolean(holder && String(holder._id) === String(me._id));
  } else if (body.secret) {
    ok = (me.passwordHash ? await verifyPassword(body.secret, me.passwordHash) : false) || (me.pinHash ? await verifyPassword(body.secret, me.pinHash) : false);
    // A card scanned into the same box.
    if (!ok && body.secret.length >= 6) {
      const holder = await authenticateCard(req, body.secret).catch(() => null);
      ok = Boolean(holder && String(holder._id) === String(me._id));
    }
  }
  await audit(req, { action: ok ? 'auth.till_unlocked' : 'auth.till_unlock_failed', entity: 'User', entityId: me._id, details: { by: body.cardCode ? 'card' : by } });
  if (!ok) throw unauthorized(body.cardCode ? 'That card is not yours: sign in as that person instead' : body.loginToken ? 'That fingerprint is not yours' : 'Wrong PIN or password');
  res.json({ ok: true });
});

/** Exchanges a one-time fingerprint login token (from /biometrics/verify) for a session. */
router.post('/biometric-login', authLimiter, async (req, res) => {
  const body = parse(z.object({ loginToken: z.string() }), req.body);
  const c = verifyShortToken<{ sub: string; tid: string; jti: string }>(body.loginToken, 'bio-login');
  if (c.tid !== String(req.tenant!._id)) throw unauthorized();
  try {
    await IdempotencyRecord.create({ key: c.jti, scope: 'bio-login', status: 'completed' });
  } catch {
    throw unauthorized('Login token already used');
  }
  const u = await User.findOne({ _id: c.sub, status: 'active' });
  if (!u) throw unauthorized();
  const s = await issueSession({ userType: 'tenant', userId: u._id, tenantId: req.tenant!._id, req, expiresAt: new Date(Date.now() + 16 * 3600_000) });
  await audit(req, { action: 'auth.login', entity: 'User', entityId: u._id, details: { method: 'fingerprint' } });
  setRefreshCookie(res, REFRESH_COOKIE, s.refreshToken);
  res.json({ accessToken: s.accessToken, expiresIn: s.expiresIn });
});

router.use(authenticate);
// Below: the signed-in user's own account (profile, sessions, password, PIN, two-factor).
router.use(signedIn('own account'));

router.get('/me', async (req, res) => {
  const a = req.auth!;
  const t = req.tenant!;
  const caps = req.capabilities!;
  const u = await User.findById(a.userId).lean();
  const user = {
    id: a.userId, name: a.name, email: a.email, roles: a.roles, branchIds: a.branchIds, kind: a.kind,
    twoFactorEnabled: Boolean(u?.twoFactor?.enabled), emailVerified: Boolean(u?.emailVerifiedAt), hasPin: Boolean(u?.pinHash), hasFingerprint: await BiometricTemplate.exists({ userId: a.userId }).then(Boolean), phone: u?.phone,
  };
  // Checkout rules: pages a plain cashier may open (Checkout itself always stays).
  const rules = mergeCheckoutRules(t.settings?.checkoutRules, t.settings ?? {});
  const blockedPaths = isPlainCashier(a.roles) ? CASHIER_PAGE_OPTIONS.filter((p) => !rules.cashierPages.includes(p.key)).map((p) => (p.key === 'dashboard' ? '/' : p.key === 'support' ? '/support' : NAVIGATION.find((n) => n.key === p.key)?.path)).filter((x): x is string => Boolean(x)) : [];
  const cashierDeskEnabled = rules.pricing.cashierDeskAtTill || (rules.pricing.wholesaleAtTill && rules.pricing.cashierDeskAtWholesale && caps.priceLists.includes('wholesale'));
  res.json({
    user,
    tenant: { id: t._id, name: t.name, slug: t.slug, businessType: caps.businessType, status: t.status, settings: t.settings, checkoutRules: rules, enabledModules: t.enabledModules, disabledModules: t.disabledModules },
    deploymentMode: env().DEPLOYMENT_MODE,
    capabilities: caps,
    permissions: [...a.permissions],
    navigation: navigationFor(caps, a.permissions).filter((n) => !blockedPaths.includes(n.path) && (n.key !== 'cashierDesk' || cashierDeskEnabled)),
    blockedPaths,
  });
});


router.get('/sessions', async (req, res) => {
  const rows = await Session.find({ userId: req.auth!.userId, tenantId: req.tenant!._id, revokedAt: null, expiresAt: { $gt: new Date() } }).sort({ lastUsedAt: -1 }).lean();
  res.json({ data: rows.map((s) => ({ id: s._id, ip: s.ip, userAgent: s.userAgent, lastUsedAt: s.lastUsedAt, createdAt: s.createdAt, current: String(s._id) === String(req.auth!.sessionId) })) });
});

router.delete('/sessions/:id', async (req, res) => {
  const id = idParam(req.params.id);
  const r = await Session.updateOne({ _id: id, userId: req.auth!.userId, tenantId: req.tenant!._id, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: 'user_revoked' } });
  if (!r.modifiedCount) throw notFound('Session');
  res.json({ ok: true });
});

router.post('/logout-all', async (req, res) => {
  await revokeAllSessions(req.auth!.userId);
  clearRefreshCookie(res, REFRESH_COOKIE);
  res.json({ ok: true });
});

router.post('/password/change', async (req, res) => {
  const body = parse(z.object({ currentPassword: z.string(), newPassword: passwordSchema }), req.body);
  const u = await User.findById(req.auth!.userId);
  if (!u || !(await verifyPassword(body.currentPassword, u.passwordHash))) throw badRequest('Current password is incorrect');
  u.passwordHash = await hashPassword(body.newPassword);
  await u.save();
  await revokeAllSessions(u._id, req.auth!.sessionId);
  await audit(req, { action: 'auth.password_changed', entity: 'User', entityId: u._id });
  res.json({ ok: true });
});

router.post('/pin', async (req, res) => {
  const body = parse(z.object({ pin: z.string().regex(/^\d{4,8}$/, 'PIN must be 4-8 digits'), password: z.string() }), req.body);
  const u = await User.findById(req.auth!.userId);
  if (!u || !(await verifyPassword(body.password, u.passwordHash))) throw badRequest('Password is incorrect');
  const lookupHash = pinLookupHash(String(req.tenant!._id), body.pin);
  if (await User.exists({ _id: { $ne: u._id }, pinLookupHash: lookupHash })) throw badRequest('That PIN is already assigned to another staff member. Choose a unique PIN for PIN-only sign-in.');
  u.pinHash = await hashPassword(body.pin);
  u.pinLookupHash = lookupHash;
  try { await u.save(); }
  catch (err: any) {
    if (err?.code === 11000 && err?.keyPattern?.pinLookupHash) throw badRequest('That PIN is already assigned to another staff member. Choose a unique PIN for PIN-only sign-in.');
    throw err;
  }
  await audit(req, { action: 'auth.pin_set', entity: 'User', entityId: u._id });
  res.json({ ok: true });
});

router.post('/2fa/setup', async (req, res) => {
  const u = await User.findById(req.auth!.userId);
  if (!u) throw notFound('User');
  const secret = generateTotpSecret();
  u.twoFactor = { ...(u.twoFactor ?? {}), enabled: Boolean(u.twoFactor?.enabled), pendingSecretEnc: encrypt(secret, String(u._id)) } as any;
  await u.save();
  const label = encodeURIComponent(`Afey POS (${req.tenant!.slug}):${u.email}`);
  res.json({ secret, otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('Afey POS')}&period=30&digits=6` });
});

router.post('/2fa/enable', async (req, res) => {
  const body = parse(z.object({ code: z.string().trim() }), req.body);
  const u = await User.findById(req.auth!.userId);
  if (!u?.twoFactor?.pendingSecretEnc) throw badRequest('Start two-factor setup first');
  const secret = decrypt(u.twoFactor.pendingSecretEnc, String(u._id));
  if (!verifyTotp(secret, body.code)) throw badRequest('Invalid verification code');
  u.twoFactor = { enabled: true, secretEnc: u.twoFactor.pendingSecretEnc } as any;
  await u.save();
  await audit(req, { action: 'auth.2fa_enabled', entity: 'User', entityId: u._id });
  res.json({ ok: true });
});

router.post('/2fa/disable', async (req, res) => {
  const body = parse(z.object({ password: z.string(), code: z.string().trim() }), req.body);
  const u = await User.findById(req.auth!.userId);
  if (!u?.twoFactor?.enabled || !u.twoFactor.secretEnc) throw badRequest('Two-factor authentication is not enabled');
  if (!(await verifyPassword(body.password, u.passwordHash)) || !verifyTotp(decrypt(u.twoFactor.secretEnc, String(u._id)), body.code)) throw badRequest('Invalid password or code');
  u.twoFactor = { enabled: false } as any;
  await u.save();
  await audit(req, { action: 'auth.2fa_disabled', entity: 'User', entityId: u._id });
  res.json({ ok: true });
});

router.post('/email/resend', async (req, res) => {
  const u = await User.findById(req.auth!.userId);
  if (!u || u.emailVerifiedAt) {
    res.json({ ok: true });
    return;
  }
  const token = await createAuthToken('email_verify', 'tenant', u._id, req.tenant!._id, 24 * 60);
  await notify({ channel: 'email', to: u.email, templateKey: 'email_verify', data: { name: u.name, link: `${appUrl()}/verify-email?token=${token}` } });
  res.json({ ok: true });
});

export const authRoutes = router;

/** Unauthenticated tenant account-recovery endpoints. */
export const recoveryRoutes = Router();

recoveryRoutes.post('/password/forgot', authLimiter, async (req, res) => {
  const body = parse(z.object({ email: z.string().trim().toLowerCase().email() }), req.body);
  const u = await User.findOne({ email: body.email, status: 'active' });
  if (u) {
    const token = await createAuthToken('password_reset', 'tenant', u._id, req.tenant!._id, 30);
    await notify({ channel: 'email', to: u.email, templateKey: 'password_reset', data: { name: u.name, link: `${appUrl()}/reset-password?token=${token}` } });
    await audit(req, { action: 'auth.password_reset_requested', entity: 'User', entityId: u._id });
  }
  // Same response whether or not the account exists.
  res.json({ ok: true });
});

recoveryRoutes.post('/password/reset', authLimiter, async (req, res) => {
  const body = parse(z.object({ token: z.string().min(10), password: passwordSchema }), req.body);
  const rec = await consumeAuthToken('password_reset', body.token, req.tenant!._id);
  const u = await User.findById(rec.userId);
  if (!u) throw notFound('User');
  u.passwordHash = await hashPassword(body.password);
  u.failedLogins = 0;
  u.lockedUntil = undefined;
  await u.save();
  await revokeAllSessions(u._id);
  await audit(req, { action: 'auth.password_reset', entity: 'User', entityId: u._id });
  res.json({ ok: true });
});

recoveryRoutes.post('/email/verify', async (req, res) => {
  const body = parse(z.object({ token: z.string().min(10) }), req.body);
  const rec = await consumeAuthToken('email_verify', body.token, req.tenant!._id);
  await User.updateOne({ _id: rec.userId }, { $set: { emailVerifiedAt: new Date() } });
  res.json({ ok: true });
});

/** Records the next attendance event for a user: clock in after a clock out (or first of all), otherwise clock out. */
export async function clockInOut(userId: unknown, method: 'card' | 'fingerprint' | 'pin', extra: { deviceId?: unknown; branchId?: unknown } = {}) {
  const lastKind = await lastEffectiveAttendanceKind(userId as any);
  const kind = lastKind === 'clock_in' ? 'clock_out' : 'clock_in';
  return AttendanceRecord.create({ userId, kind, method, source: extra.deviceId ? 'device' : 'signin', ...extra });
}

/** Address of the web app, used in emailed links. */
export function appUrl(): string {
  return env().PUBLIC_APP_URL.replace(/\/$/, '');
}

/** Validates a manager override token for a permission and consumes it (single use). */
export async function consumeOverride(token: string | undefined, permission: Permission, tenantId: string, forUser: string): Promise<string | null> {
  if (!token) return null;
  const c = verifyShortToken<{ sub: string; tid: string; perm: string; for: string; jti: string }>(token, 'override');
  if (c.tid !== tenantId || c.perm !== permission || c.for !== forUser) throw forbidden('Override token does not match this action');
  try {
    await IdempotencyRecord.create({ key: c.jti, scope: 'override', status: 'completed' });
  } catch {
    throw forbidden('Override token has already been used');
  }
  return c.sub;
}
