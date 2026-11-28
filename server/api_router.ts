import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Express, Request, Response, NextFunction } from 'express';
import { GoogleGenAI } from '@google/genai';
import {
  deleteUserProvider,
  getPlatformGeminiConfigured,
  listUserProviders,
  upsertUserProvider,
} from './ai_vault.ts';
import {
  AiServiceError,
  generateTemplatesWithAi,
  testAiProviderConnection,
} from './ai_template_engine.ts';
import { mountSocialCircleRoutes } from './social_circle/router.ts';
import { mountMediaRoutes } from './media_router.ts';
import { mountDiscoveryRoutes } from './discovery_router.ts';
import { mountV1ApiRoutes } from './v1/router.ts';
import type { AuthedRequest, VerifiedUser } from './v1/context.ts';
import {
  checkSignupIdentifierAvailability,
  countAuthDirectoryEntries,
  findAuthEmailByIdentifier,
  getAuthDirectoryStatus,
  upsertAuthDirectoryEntry,
} from './auth_directory.ts';
import { importFirebaseUsersList, syncAllFirebaseUsers } from './firebase_sync.ts';

const firebaseConfigPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
const firebaseConfig = fs.existsSync(firebaseConfigPath)
  ? JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf-8'))
  : {};

interface EmailOtpEntry {
  code: string;
  expiresAt: number;
  attempts: number;
}

const emailOtpStore = new Map<string, EmailOtpEntry>();
const EPHEMERAL_SERVER_SECRET = crypto.randomBytes(32).toString('hex');
const SERVER_SECRET = process.env.SESSION_SECRET || EPHEMERAL_SERVER_SECRET;
const ADMIN_EMAILS = new Set([
  'kj74647688@gmail.com',
  'shrevansh7@gmail.com',
  'jeestudywallah@gmail.com',
]);
const rateBuckets = new Map<string, number[]>();

function isAdminUserServer(user: any): boolean {
  const email = String(user?.email || '').trim().toLowerCase();
  return Boolean(email && ADMIN_EMAILS.has(email) && user?.emailVerified);
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  if (!aHex || !bHex) return false;
  const a = Buffer.from(aHex, 'utf8');
  const b = Buffer.from(bHex, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const timestamps = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (timestamps.length >= maxRequests) {
    const oldest = timestamps[0] || now;
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000));
    rateBuckets.set(key, timestamps);
    return { allowed: false, retryAfterSec };
  }
  timestamps.push(now);
  rateBuckets.set(key, timestamps);
  return { allowed: true, retryAfterSec: 0 };
}

export async function verifyFirebaseToken(idToken: string): Promise<any | null> {
  if (!idToken || !firebaseConfig.apiKey) return null;
  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!res.ok) return null;
    const data: any = await res.json();
    const user = data?.users?.[0];
    if (!user?.localId) return null;
    return {
      uid: user.localId,
      email: user.email || '',
      emailVerified: Boolean(user.emailVerified),
      phoneNumber: user.phoneNumber || '',
      displayName: user.displayName || '',
      idToken,
    };
  } catch {
    return null;
  }
}

async function verifyOptionalBearer(req: AuthedRequest): Promise<VerifiedUser | null> {
  const authHeader = String(req.headers['authorization'] || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) return null;
  const verified = await verifyFirebaseToken(token);
  if (verified) req.verifiedUser = verified;
  return verified;
}

async function requireVerifiedBearer(req: AuthedRequest, res: Response): Promise<VerifiedUser | null> {
  const authHeader = String(req.headers['authorization'] || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const verified = await verifyFirebaseToken(token);
  if (!verified) {
    if (req.originalUrl.startsWith('/api/v1')) {
      res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required. Please sign in to NEXORA.',
          requestId: req.requestId || null,
        },
      });
    } else {
      res.status(401).json({ error: 'Authentication required. Please sign in to NEXORA.' });
    }
    return null;
  }
  req.verifiedUser = verified;
  return verified;
}

export function mountNexoraApiRoutes(
  app: Express,
  options?: { wsBroadcastRef?: { broadcastToUids?: (uids: string[], payload: Record<string, any>) => void } }
): void {
  // Security headers + block direct static access to private server vault directory
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (req.path.startsWith('/.data') || req.path.startsWith('/server/')) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    next();
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      service: 'nexora-api',
      projectId: firebaseConfig.projectId || null,
      platformGeminiConfigured: getPlatformGeminiConfigured(),
    });
  });

  app.post('/api/auth/rate-check', (req: Request, res: Response) => {
    const body = req.body || {};
    const kind = String(body.kind || 'otp');
    const identifier = String(body.identifier || 'anon').slice(0, 64);
    const ip = String(req.socket?.remoteAddress || 'local');
    const result = checkRateLimit(`${kind}:${ip}:${identifier}`, 5, 5 * 60 * 1000);
    if (!result.allowed) {
      res.status(429).json({
        allowed: false,
        retryAfterSec: result.retryAfterSec,
        error: `Too many requests. Wait ${result.retryAfterSec}s.`,
      });
      return;
    }
    res.json({ allowed: true });
  });

  app.post('/api/auth/check-signup-identifiers', async (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const username = typeof body.username === 'string' ? body.username.trim().slice(0, 64) : '';
    const phoneNumber = typeof body.phoneNumber === 'string' ? body.phoneNumber.trim().slice(0, 32) : '';
    const ip = String(req.socket?.remoteAddress || 'local');
    const rate = checkRateLimit(`signup-check:${ip}`, 20, 5 * 60 * 1000);
    if (!rate.allowed) {
      res.status(429).json({
        ok: false,
        error: `Too many requests. Please wait ${rate.retryAfterSec}s before retrying.`,
      });
      return;
    }
    const verified = await verifyOptionalBearer(req as AuthedRequest);
    const result = checkSignupIdentifierAvailability({
      username,
      phoneNumber,
      excludeUid: verified?.uid,
    });
    if (!result.ok) {
      res.status(409).json(result);
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/auth/setup-status', async (req: Request, res: Response) => {
    const verified = await requireVerifiedBearer(req as AuthedRequest, res);
    if (!verified) return;
    res.json({ ok: true, ...getAuthDirectoryStatus(verified.uid) });
  });

  app.post('/api/auth/register-identifier', async (req: Request, res: Response) => {
    const verified = await requireVerifiedBearer(req as AuthedRequest, res);
    if (!verified) return;

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const username = typeof body.username === 'string' ? body.username.trim().slice(0, 64) : undefined;
    const phoneNumber = typeof body.phoneNumber === 'string' ? body.phoneNumber.trim().slice(0, 32) : undefined;
    const gender = typeof body.gender === 'string' ? body.gender.trim().slice(0, 32) : undefined;
    const setupCompleted = typeof body.setupCompleted === 'boolean' ? body.setupCompleted : undefined;
    const authEmail = String(verified.email || '').trim().toLowerCase();

    if (!authEmail) {
      res.status(400).json({ ok: false, error: 'Account email identity is missing.' });
      return;
    }

    const result = upsertAuthDirectoryEntry({
      uid: verified.uid,
      authEmail,
      username,
      phoneNumber,
      gender,
      setupCompleted,
    });
    if (!result.ok) {
      res.status(409).json(result);
      return;
    }
    res.json({
      ok: true,
      setupCompleted: Boolean(result.record?.setupCompleted),
      gender: result.record?.gender || '',
      username: result.record?.usernameLower || '',
    });
  });

  app.get('/api/auth/firebase-users/status', async (req: Request, res: Response) => {
    const verified = await requireVerifiedBearer(req as AuthedRequest, res);
    if (!verified) return;
    if (!isAdminUserServer(verified)) {
      res.status(403).json({ ok: false, error: 'Administrator permission required.' });
      return;
    }
    res.json({ ok: true, directoryCount: countAuthDirectoryEntries() });
  });

  app.post('/api/auth/sync-firebase-users', async (req: Request, res: Response) => {
    const verified = await requireVerifiedBearer(req as AuthedRequest, res);
    if (!verified) return;
    if (!isAdminUserServer(verified)) {
      res.status(403).json({ ok: false, error: 'Administrator permission required.' });
      return;
    }
    const rate = checkRateLimit(`fb-sync:${verified.uid}`, 10, 5 * 60 * 1000);
    if (!rate.allowed) {
      res.status(429).json({ ok: false, error: `Too many sync requests. Wait ${rate.retryAfterSec}s.` });
      return;
    }
    const result = await syncAllFirebaseUsers({ callerToken: verified.idToken });
    if (!result.ok) {
      res.status(result.needsIamGrant ? 403 : 500).json({
        ...result,
        directoryCount: countAuthDirectoryEntries(),
      });
      return;
    }
    res.json({
      ...result,
      directoryCount: countAuthDirectoryEntries(),
    });
  });

  app.post('/api/auth/import-firebase-users', async (req: Request, res: Response) => {
    const verified = await requireVerifiedBearer(req as AuthedRequest, res);
    if (!verified) return;
    if (!isAdminUserServer(verified)) {
      res.status(403).json({ ok: false, error: 'Administrator permission required.' });
      return;
    }
    const rate = checkRateLimit(`fb-import:${verified.uid}`, 10, 5 * 60 * 1000);
    if (!rate.allowed) {
      res.status(429).json({ ok: false, error: `Too many import requests. Wait ${rate.retryAfterSec}s.` });
      return;
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const payload = Array.isArray(body) ? body : body.users ?? body;
    const result = await importFirebaseUsersList(payload);
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    res.json({
      ...result,
      directoryCount: countAuthDirectoryEntries(),
    });
  });

  app.post('/api/auth/password-login', async (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!identifier || identifier.length > 200 || !password || password.length > 256) {
      res.status(400).json({ ok: false, error: 'Enter your User ID, Email ID, or Mobile number and password.' });
      return;
    }

    const ip = String(req.socket?.remoteAddress || 'local');
    const rate = checkRateLimit(`pw-login:${ip}:${identifier.toLowerCase().slice(0, 48)}`, 10, 5 * 60 * 1000);
    if (!rate.allowed) {
      res.status(429).json({
        ok: false,
        error: `Too many sign-in attempts. Please wait ${rate.retryAfterSec}s before trying again.`,
      });
      return;
    }

    const resolvedEmail = findAuthEmailByIdentifier(identifier);
    if (!resolvedEmail || !firebaseConfig.apiKey) {
      res.status(401).json({
        ok: false,
        error: 'Incorrect User ID, Email ID, Mobile number, or password.',
      });
      return;
    }

    try {
      const verifyRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: resolvedEmail,
            password,
            returnSecureToken: true,
          }),
        }
      );

      if (!verifyRes.ok) {
        const errPayload: any = await verifyRes.json().catch(() => ({}));
        const code = String(errPayload?.error?.message || '');
        if (code.includes('TOO_MANY_ATTEMPTS')) {
          res.status(429).json({
            ok: false,
            error: 'Site is busy right now. Please wait a moment and try again.',
          });
          return;
        }
        res.status(401).json({
          ok: false,
          error: 'Incorrect User ID, Email ID, Mobile number, or password.',
        });
        return;
      }

      res.json({ ok: true, authEmail: resolvedEmail });
    } catch {
      res.status(503).json({
        ok: false,
        error: 'Site is busy right now. Please try again in a moment.',
      });
    }
  });

  app.post('/api/auth/verify-session', async (req: Request, res: Response) => {
    const verified = await requireVerifiedBearer(req, res);
    if (!verified) return;

    let otpVerified = false;
    const cookieHeader = String(req.headers['cookie'] || '');
    const match = cookieHeader.match(/(?:^|;\s*)nx_otp_sig=([^;]+)/);
    if (match && verified.email) {
      const expected = crypto
        .createHmac('sha256', SERVER_SECRET)
        .update(`verified:${verified.email.toLowerCase()}`)
        .digest('hex');
      if (timingSafeHexEqual(match[1], expected)) {
        otpVerified = true;
      }
    }
    res.json({ verified: true, otpVerified, user: verified });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const cookieFlags = isHttpsRequest(req)
      ? 'HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=0'
      : 'HttpOnly; SameSite=Lax; Path=/; Max-Age=0';
    res.setHeader('Set-Cookie', `nx_otp_sig=; ${cookieFlags}`);
    res.json({ ok: true });
  });

  app.post('/api/auth/send-email-otp', (req: Request, res: Response) => {
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }

    const ip = String(req.socket?.remoteAddress || 'local');
    const limitCheck = checkRateLimit(`email-otp:${ip}:${email}`, 5, 5 * 60 * 1000);
    if (!limitCheck.allowed) {
      res.status(429).json({
        error: `Too many requests. Please wait ${limitCheck.retryAfterSec}s before retrying.`,
      });
      return;
    }

    const code = crypto.randomInt(100000, 999999).toString();
    emailOtpStore.set(email, {
      code,
      expiresAt: Date.now() + 10 * 60 * 1000,
      attempts: 0,
    });

    if (firebaseConfig.apiKey) {
      fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestType: 'EMAIL_SIGNIN',
            email,
            continueUrl: `${req.headers.origin || 'http://localhost:3000'}/login.html`,
            canHandleCodeInApp: true,
          }),
        }
      ).catch(() => {});
    }

    res.json({
      ok: true,
      message: `Verification code sent to ${email}.`,
      expiresInSec: 600,
    });
  });

  app.post('/api/auth/verify-email-otp', async (req: Request, res: Response) => {
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase();
    const code = String(body.otp || '').trim();

    if (!email || !code) {
      res.status(400).json({ error: 'Email and 6-digit verification code are required.' });
      return;
    }

    const entry = emailOtpStore.get(email);
    if (!entry) {
      res.status(400).json({ error: 'No active OTP found. Please click "Send Email OTP" first.' });
      return;
    }
    if (Date.now() > entry.expiresAt) {
      emailOtpStore.delete(email);
      res.status(400).json({ error: 'Verification code has expired. Please request a new code.' });
      return;
    }
    if (entry.attempts >= 5) {
      emailOtpStore.delete(email);
      res.status(429).json({ error: 'Too many incorrect attempts. Please request a new code.' });
      return;
    }
    if (entry.code !== code) {
      entry.attempts += 1;
      res.status(400).json({ error: 'Invalid 6-digit OTP code. Please check and retry.' });
      return;
    }

    emailOtpStore.delete(email);

    const otpSig = crypto
      .createHmac('sha256', SERVER_SECRET)
      .update(`verified:${email}`)
      .digest('hex');

    const cookieFlags = isHttpsRequest(req)
      ? 'HttpOnly; Secure; SameSite=None; Partitioned; Path=/; Max-Age=86400'
      : 'HttpOnly; SameSite=Lax; Path=/; Max-Age=86400';

    res.setHeader('Set-Cookie', `nx_otp_sig=${otpSig}; ${cookieFlags}`);
    res.json({ ok: true, email, verified: true });
  });

  app.get('/api/search', async (req: Request, res: Response) => {
    const user = await requireVerifiedBearer(req, res);
    if (!user) return;
    try {
      const qParam = String(req.query.q || 'NEXORA Community platform');
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        res.json({
          answer: `Search Results for "${qParam}": NEXORA connects communities with real-time channels, voice rooms, and Firebase-backed authentication.`,
          chunks: [],
        });
        return;
      }
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `The user in a community app asked: "${qParam}". Provide a concise, helpful 2-3 sentence answer suitable for a community bot. Use search grounding.`,
        config: { tools: [{ googleSearch: {} }] },
      });
      res.json({
        answer: response.text || 'No information found.',
        chunks: response.candidates?.[0]?.groundingMetadata?.groundingChunks || [],
      });
    } catch (err: any) {
      res.json({
        answer: 'Live query processed for community chat.',
        error: err?.message,
      });
    }
  });

  /* ---------- AI PROVIDER CONFIGURATION & SECURE PROXY ROUTES ---------- */

  app.get('/api/ai-providers', async (req: Request, res: Response) => {
    const user = await requireVerifiedBearer(req, res);
    if (!user) return;
    res.json({
      platformGeminiConfigured: getPlatformGeminiConfigured(),
      providers: listUserProviders(user.uid),
    });
  });

  app.post('/api/ai-providers', async (req: Request, res: Response) => {
    const user = await requireVerifiedBearer(req, res);
    if (!user) return;

    const rate = checkRateLimit(`ai-cfg:${user.uid}`, 20, 60 * 1000);
    if (!rate.allowed) {
      res.status(429).json({ error: `Rate limit exceeded. Retry in ${rate.retryAfterSec}s.` });
      return;
    }

    const body = req.body || {};
    const result = upsertUserProvider(user.uid, {
      id: body.id ? String(body.id) : undefined,
      provider: body.provider,
      label: body.label,
      apiKey: body.apiKey,
      baseUrl: body.baseUrl,
      textModel: body.textModel,
      imageModel: body.imageModel,
      isDefault: body.isDefault,
    });

    if (!result.ok || !result.record) {
      res.status(400).json({ error: result.error || 'Could not save AI provider.' });
      return;
    }

    res.json({
      ok: true,
      provider: result.record,
      providers: listUserProviders(user.uid),
    });
  });

  app.delete('/api/ai-providers/:configId', async (req: Request, res: Response) => {
    const user = await requireVerifiedBearer(req, res);
    if (!user) return;
    const configId = String(req.params.configId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const removed = deleteUserProvider(user.uid, configId);
    if (!removed) {
      res.status(404).json({ error: 'Provider configuration not found.' });
      return;
    }
    res.json({ ok: true, providers: listUserProviders(user.uid) });
  });

  app.post('/api/ai-providers/test', async (req: Request, res: Response) => {
    const user = await requireVerifiedBearer(req, res);
    if (!user) return;

    const rate = checkRateLimit(`ai-test:${user.uid}`, 12, 60 * 1000);
    if (!rate.allowed) {
      res.status(429).json({ error: `Too many connection tests. Wait ${rate.retryAfterSec}s.` });
      return;
    }

    const body = req.body || {};
    try {
      const result = await testAiProviderConnection(user.uid, {
        configId: body.configId ? String(body.configId) : undefined,
        provider: body.provider,
        apiKey: body.apiKey,
        baseUrl: body.baseUrl,
        textModel: body.textModel,
        imageModel: body.imageModel,
      });
      res.json(result);
    } catch (err: any) {
      if (err instanceof AiServiceError) {
        res.status(err.statusCode).json({ ok: false, error: err.message, code: err.code, retryable: err.retryable });
        return;
      }
      res.status(500).json({ ok: false, error: err?.message || 'Connection test failed.' });
    }
  });

  app.post('/api/templates/generate', async (req: Request, res: Response) => {
    const user = await requireVerifiedBearer(req, res);
    if (!user) return;

    const rate = checkRateLimit(`ai-gen:${user.uid}`, 12, 60 * 1000);
    if (!rate.allowed) {
      res.status(429).json({
        error: `AI generation limit reached for now. Retry in ${rate.retryAfterSec}s.`,
        code: 'RATE_LIMIT',
        retryable: true,
      });
      return;
    }

    const body = req.body || {};
    try {
      const result = await generateTemplatesWithAi({
        uid: user.uid,
        providerConfigId: body.providerConfigId ? String(body.providerConfigId) : 'platform',
        prompt: String(body.prompt || ''),
        templateName: body.templateName ? String(body.templateName) : '',
        category: body.category ? String(body.category) : 'Social Media Posts',
        style: body.style ? String(body.style) : 'Modern',
        aspectRatio: body.aspectRatio ? String(body.aspectRatio) : '1:1',
        customWidth: body.customWidth ? Number(body.customWidth) : undefined,
        customHeight: body.customHeight ? Number(body.customHeight) : undefined,
        primaryColor: body.primaryColor ? String(body.primaryColor) : undefined,
        secondaryColor: body.secondaryColor ? String(body.secondaryColor) : undefined,
        accentColor: body.accentColor ? String(body.accentColor) : undefined,
        backgroundType: body.backgroundType ? String(body.backgroundType) : undefined,
        fontPreference: body.fontPreference ? String(body.fontPreference) : undefined,
        variationCount: body.variationCount ? Number(body.variationCount) : 2,
        referenceImageDataUrl: body.referenceImageDataUrl ? String(body.referenceImageDataUrl).slice(0, 4_000_000) : '',
        generateImageAsset: Boolean(body.generateImageAsset),
      });
      res.json({ ok: true, ...result });
    } catch (err: any) {
      if (err instanceof AiServiceError) {
        res.status(err.statusCode).json({
          ok: false,
          error: err.message,
          code: err.code,
          retryable: err.retryable,
        });
        return;
      }
      res.status(500).json({
        ok: false,
        error: err?.message || 'Template generation failed.',
        code: 'GENERATION_FAILED',
        retryable: true,
      });
    }
  });

  mountMediaRoutes(app, {
    requireVerifiedBearer,
    checkRateLimit,
    isAdminUserServer,
  });

  mountDiscoveryRoutes(app, {
    requireVerifiedBearer,
    checkRateLimit,
  });

  mountSocialCircleRoutes(app, {
    verifyFirebaseToken,
    checkRateLimit,
  });

  mountV1ApiRoutes(app, {
    projectId: firebaseConfig.projectId || null,
    requireVerifiedBearer,
    verifyOptionalBearer,
    checkRateLimit,
    isAdminUserServer,
    wsBroadcastRef: options?.wsBroadcastRef,
  });

  // Best-effort initial sync of existing Firebase Auth / Firestore users into directory on startup
  syncAllFirebaseUsers()
    .then((res) => {
      if (res.ok && res.authUsersCount > 0) {
        console.info(`Firebase startup sync: ${res.authUsersCount} Auth user(s), ${res.directorySyncedCount} directory entries.`);
      }
    })
    .catch(() => {});
}
