import fs from 'fs';
import path from 'path';
import { getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore, type Firestore } from 'firebase-admin/firestore';
import {
  isValidEmailAddress,
  normalizeGender,
  normalizePhoneDigits,
  normalizeUserId,
  upsertAuthDirectoryEntry,
} from './auth_directory.ts';

interface FirebaseAppletConfig {
  projectId?: string;
  databaseURL?: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseConfig(): FirebaseAppletConfig {
  const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (!fs.existsSync(cfgPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    return {};
  }
}

function getAdminApp(): App | null {
  const cfg = loadFirebaseConfig();
  if (!cfg.projectId || cfg.projectId === 'remixed-project-id') {
    return null;
  }
  return getApps().length ? getApp() : initializeApp({ projectId: cfg.projectId });
}

function getAdminFirestore(adminApp: App): Firestore {
  const cfg = loadFirebaseConfig();
  const dbId = String(cfg.firestoreDatabaseId || '').trim();
  if (!dbId || dbId === '(default)') {
    return getFirestore(adminApp);
  }
  return getFirestore(adminApp, dbId);
}

function sanitizeHandle(raw: string, seed = ''): string {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
  if (cleaned.length >= 2) {
    return cleaned.slice(0, 40);
  }
  const cleanSeed = String(seed || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 8);
  return cleanSeed.length >= 2 ? `nx_${cleanSeed}` : 'nx_member';
}

function computeInitials(name: string): string {
  const cleaned = String(name || '').trim();
  if (!cleaned) return 'NX';
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const a = Array.from(parts[0])[0] || '';
    const b = Array.from(parts[1])[0] || '';
    const init = (a + b).toUpperCase().trim();
    return init ? init.slice(0, 4) : 'NX';
  }
  const init = Array.from(cleaned).slice(0, 2).join('').toUpperCase().trim();
  return init ? init.slice(0, 4) : 'NX';
}

function isIamPermissionError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  if (code === 7 || code === '7' || code === 'PERMISSION_DENIED' || code === 'auth/insufficient-permission') {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  const lower = msg.toLowerCase();
  return (
    lower.includes('permission_denied') ||
    lower.includes('permission denied') ||
    lower.includes('insufficient') ||
    lower.includes('could not load the default credentials') ||
    lower.includes('does not have permission') ||
    lower.includes('forbidden')
  );
}

export interface NormalizedImportUser {
  uid: string;
  email: string;
  displayName: string;
  username: string;
  phoneNumber: string;
  avatar: string;
  gender: string;
  onboardingCompleted?: boolean;
}

function normalizeRawUser(raw: any): NormalizedImportUser | null {
  if (!raw || typeof raw !== 'object') return null;
  const uid = String(raw.uid || raw.localId || raw.id || raw.userId || '').trim().slice(0, 128);
  if (!uid || !/^[a-zA-Z0-9_\\-]+$/.test(uid)) return null;

  const rawEmail = String(raw.email || '').trim().toLowerCase();
  const email = isValidEmailAddress(rawEmail) ? rawEmail : '';

  const rawPhone = String(raw.phoneNumber || raw.phone || raw.mobile || '').trim();
  const phoneDigits = normalizePhoneDigits(rawPhone);

  const rawName = String(raw.displayName || raw.name || raw.fullName || '').trim();
  const displayName = (rawName || (email ? email.split('@')[0] : '') || 'NEXORA Member').slice(0, 120);

  const rawHandle = String(raw.username || raw.handle || raw.userHandle || '').trim();
  const candidateHandle = normalizeUserId(rawHandle) || sanitizeHandle(email ? email.split('@')[0] : displayName, uid);

  const avatar = String(raw.avatar || raw.photoURL || raw.photoUrl || '').trim().slice(0, 200000);
  const genderCheck = normalizeGender(raw.gender);
  const gender = genderCheck.valid ? genderCheck.value : '';
  const onboardingCompleted = typeof raw.onboardingCompleted === 'boolean' ? raw.onboardingCompleted : undefined;

  return {
    uid,
    email,
    displayName,
    username: candidateHandle,
    phoneNumber: phoneDigits,
    avatar,
    gender,
    onboardingCompleted,
  };
}

function registerUserInDirectory(u: NormalizedImportUser): boolean {
  if (!u.email) return false;
  let attempt = upsertAuthDirectoryEntry({
    uid: u.uid,
    authEmail: u.email,
    username: u.username,
    ...(u.phoneNumber ? { phoneNumber: u.phoneNumber } : {}),
    ...(u.gender ? { gender: u.gender } : {}),
    ...(u.onboardingCompleted !== undefined ? { setupCompleted: u.onboardingCompleted } : {}),
  });

  if (!attempt.ok) {
    const fallbackUsername = sanitizeHandle(`${u.username}_${u.uid.slice(0, 4)}`, u.uid);
    attempt = upsertAuthDirectoryEntry({
      uid: u.uid,
      authEmail: u.email,
      username: fallbackUsername,
      ...(u.onboardingCompleted !== undefined ? { setupCompleted: u.onboardingCompleted } : {}),
    });
  }
  return attempt.ok;
}

async function fetchRtdbUsersIfAccessible(callerToken?: string): Promise<any[]> {
  const cfg = loadFirebaseConfig();
  const dbUrl = String(cfg.databaseURL || '').trim().replace(/\/+$/, '');
  if (!dbUrl || !callerToken) return [];

  for (const node of ['users', 'Users']) {
    try {
      const res = await fetch(`${dbUrl}/${node}.json?auth=${encodeURIComponent(callerToken)}`, {
        method: 'GET',
      });
      if (!res.ok) continue;
      const data: any = await res.json().catch(() => null);
      if (data && typeof data === 'object' && !data.error) {
        return Object.entries(data).map(([key, val]) => ({
          uid: key,
          ...(val && typeof val === 'object' ? val : {}),
        }));
      }
    } catch {
      // ignore unreachable RTDB node
    }
  }
  return [];
}

async function upsertFirestorePublicProfile(
  db: Firestore,
  u: NormalizedImportUser,
  existingData?: Record<string, any> | null
): Promise<boolean> {
  const userRef = db.collection('users').doc(u.uid);
  const validStatuses = new Set(['online', 'idle', 'dnd', 'offline', 'invisible']);

  if (!existingData) {
    await userRef.set({
      id: u.uid,
      username: u.username,
      displayName: u.displayName,
      initials: computeInitials(u.displayName),
      avatar: u.avatar,
      coverPhoto: '',
      bio: 'Connect. Create. Share.',
      website: '',
      locationLabel: '',
      interests: [],
      status: 'offline',
      customStatus: 'Active on NEXORA',
      accountPrivacy: 'everyone',
      ...(u.gender ? { gender: u.gender } : {}),
      ...(u.onboardingCompleted !== undefined ? { onboardingCompleted: u.onboardingCompleted } : { onboardingCompleted: false }),
      followersCount: 0,
      followingCount: 0,
      postsCount: 0,
      lastSeenMs: Date.now(),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });

    if (u.email || u.phoneNumber) {
      await userRef.collection('private').doc('info').set(
        {
          email: u.email,
          ...(u.phoneNumber ? { phoneNumber: u.phoneNumber } : {}),
          authProvider: 'firebase-sync',
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
    return true;
  }

  const patch: Record<string, any> = {};
  if (!existingData.id) patch.id = u.uid;
  if (!existingData.username) patch.username = u.username;
  if (!existingData.displayName) patch.displayName = u.displayName;
  if (!existingData.initials) patch.initials = computeInitials(existingData.displayName || u.displayName);
  if (!validStatuses.has(String(existingData.status || ''))) patch.status = 'offline';
  if (!existingData.createdAt) patch.createdAt = FieldValue.serverTimestamp();

  if (Object.keys(patch).length > 0) {
    patch.updatedAt = FieldValue.serverTimestamp();
    await userRef.update(patch);
    return true;
  }
  return false;
}

export async function syncAllFirebaseUsers(options?: { callerToken?: string }): Promise<{
  ok: boolean;
  needsIamGrant?: boolean;
  authUsersCount: number;
  firestoreSyncedCount: number;
  rtdbUsersCount: number;
  directorySyncedCount: number;
  error?: string;
}> {
  const adminApp = getAdminApp();
  if (!adminApp) {
    return {
      ok: false,
      authUsersCount: 0,
      firestoreSyncedCount: 0,
      rtdbUsersCount: 0,
      directorySyncedCount: 0,
      error: 'Firebase project is not configured.',
    };
  }

  let authUsersCount = 0;
  let firestoreSyncedCount = 0;
  let rtdbUsersCount = 0;
  let directorySyncedCount = 0;

  try {
    const adminAuth = getAuth(adminApp);
    const adminDb = getAdminFirestore(adminApp);

    // 1. Fetch existing Firestore user docs
    const existingDocs = new Map<string, Record<string, any>>();
    const fsSnap = await adminDb.collection('users').limit(1000).get();
    fsSnap.forEach((docSnap) => {
      existingDocs.set(docSnap.id, docSnap.data() || {});
    });

    // 2. Fetch all Firebase Auth users via Admin SDK
    const mergedUsers = new Map<string, NormalizedImportUser>();
    let pageToken: string | undefined = undefined;
    do {
      const page = await adminAuth.listUsers(1000, pageToken);
      for (const userRecord of page.users) {
        authUsersCount += 1;
        const fsDoc = existingDocs.get(userRecord.uid);
        const normalized = normalizeRawUser({
          uid: userRecord.uid,
          email: userRecord.email || '',
          displayName: fsDoc?.displayName || fsDoc?.name || userRecord.displayName || '',
          username: fsDoc?.username || fsDoc?.userId || fsDoc?.handle || '',
          phoneNumber: fsDoc?.phoneNumber || fsDoc?.phone || userRecord.phoneNumber || '',
          photoURL: fsDoc?.avatar || userRecord.photoURL || '',
          gender: fsDoc?.gender || '',
          onboardingCompleted: typeof fsDoc?.onboardingCompleted === 'boolean' ? fsDoc.onboardingCompleted : undefined,
        });
        if (normalized) {
          mergedUsers.set(normalized.uid, normalized);
        }
      }
      pageToken = page.pageToken;
    } while (pageToken);

    // 3. Also merge any RTDB users if accessible with caller token
    const rtdbRaw = await fetchRtdbUsersIfAccessible(options?.callerToken);
    for (const rawRtdb of rtdbRaw) {
      rtdbUsersCount += 1;
      const normalized = normalizeRawUser(rawRtdb);
      if (normalized && !mergedUsers.has(normalized.uid)) {
        mergedUsers.set(normalized.uid, normalized);
      }
    }

    // 4. Also merge any Firestore-only user docs
    for (const [docUid, docData] of existingDocs.entries()) {
      if (!mergedUsers.has(docUid)) {
        const normalized = normalizeRawUser({ uid: docUid, ...docData });
        if (normalized) {
          mergedUsers.set(normalized.uid, normalized);
        }
      }
    }

    // 5. Persist into auth directory and backfill Firestore users collection
    for (const userObj of mergedUsers.values()) {
      if (registerUserInDirectory(userObj)) {
        directorySyncedCount += 1;
      }
      const existingFs = existingDocs.get(userObj.uid) || null;
      const didSyncFs = await upsertFirestorePublicProfile(adminDb, userObj, existingFs);
      if (didSyncFs) {
        firestoreSyncedCount += 1;
      }
    }

    return {
      ok: true,
      authUsersCount,
      firestoreSyncedCount,
      rtdbUsersCount,
      directorySyncedCount,
    };
  } catch (err) {
    if (isIamPermissionError(err)) {
      return {
        ok: false,
        needsIamGrant: true,
        authUsersCount: 0,
        firestoreSyncedCount: 0,
        rtdbUsersCount: 0,
        directorySyncedCount: 0,
        error: 'Server-side Firebase Admin access requires IAM permission on your Firebase project.',
      };
    }
    return {
      ok: false,
      authUsersCount: 0,
      firestoreSyncedCount: 0,
      rtdbUsersCount: 0,
      directorySyncedCount: 0,
      error: err instanceof Error ? err.message : 'Could not sync Firebase users.',
    };
  }
}

export async function importFirebaseUsersList(rawUsersInput: unknown): Promise<{
  ok: boolean;
  importedCount: number;
  firestoreSyncedCount: number;
  skippedCount: number;
  error?: string;
}> {
  const list = Array.isArray(rawUsersInput)
    ? rawUsersInput
    : rawUsersInput && typeof rawUsersInput === 'object' && Array.isArray((rawUsersInput as any).users)
      ? (rawUsersInput as any).users
      : null;

  if (!list) {
    return {
      ok: false,
      importedCount: 0,
      firestoreSyncedCount: 0,
      skippedCount: 0,
      error: 'Expected a JSON array of users or { "users": [...] } export.',
    };
  }

  let importedCount = 0;
  let firestoreSyncedCount = 0;
  let skippedCount = 0;

  let adminDb: Firestore | null = null;
  try {
    const app = getAdminApp();
    if (app) adminDb = getAdminFirestore(app);
  } catch {
    adminDb = null;
  }

  for (const item of list.slice(0, 2000)) {
    const normalized = normalizeRawUser(item);
    if (!normalized) {
      skippedCount += 1;
      continue;
    }

    if (registerUserInDirectory(normalized)) {
      importedCount += 1;
    }

    if (adminDb) {
      try {
        const snap = await adminDb.collection('users').doc(normalized.uid).get();
        const didSync = await upsertFirestorePublicProfile(adminDb, normalized, snap.exists ? snap.data() || {} : null);
        if (didSync) firestoreSyncedCount += 1;
      } catch {
        // Non-fatal if IAM isn't granted for Admin Firestore writes
      }
    }
  }

  return {
    ok: true,
    importedCount,
    firestoreSyncedCount,
    skippedCount,
  };
}
