import path from 'path';
import { readJsStoreWithMigration, writeJsStore } from './js_store_io.ts';

export interface AuthDirectoryRecord {
  uid: string;
  authEmail: string;
  usernameLower: string;
  phoneDigits: string;
  gender?: string;
  setupCompleted?: boolean;
  updatedAtMs: number;
}

const ALLOWED_GENDERS = new Set(['', 'male', 'female', 'non_binary', 'other', 'prefer_not_to_say']);

export function normalizeGender(raw: unknown): { valid: boolean; value: string } {
  if (raw === undefined || raw === null) return { valid: true, value: '' };
  const val = String(raw).trim().toLowerCase();
  if (!ALLOWED_GENDERS.has(val)) return { valid: false, value: '' };
  return { valid: true, value: val };
}

const DATA_DIR = path.resolve(process.cwd(), '.data');
const DIRECTORY_PATH = path.join(DATA_DIR, 'auth_directory.js');
const LEGACY_DIRECTORY_JSON_PATH = path.join(DATA_DIR, 'auth_directory.json');

function readDirectory(): Record<string, AuthDirectoryRecord> {
  const parsed = readJsStoreWithMigration<Record<string, AuthDirectoryRecord>>(
    DIRECTORY_PATH,
    LEGACY_DIRECTORY_JSON_PATH,
    {}
  );
  return parsed && typeof parsed === 'object' ? parsed : {};
}

function writeDirectory(data: Record<string, AuthDirectoryRecord>): void {
  writeJsStore(DIRECTORY_PATH, data, { mode: 0o600, atomic: true, pretty: true });
}

export function normalizeUserId(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.includes('@')) return '';
  const lower = trimmed.toLowerCase();
  if (!/^[a-z0-9._-]{2,40}$/.test(lower)) return '';
  return lower;
}

export function normalizePhoneDigits(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.includes('@')) return '';
  // Reject strings that contain letters (User IDs)
  if (/[a-zA-Z]/.test(trimmed)) return '';
  const digits = trimmed.replace(/[^\d]/g, '');
  if (digits.length < 7 || digits.length > 15) return '';
  return digits;
}

export function isValidEmailAddress(raw: string): boolean {
  const trimmed = String(raw || '').trim().toLowerCase();
  return trimmed.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

export function checkSignupIdentifierAvailability(input: {
  username?: string;
  phoneNumber?: string;
  excludeUid?: string;
}): { ok: boolean; field?: 'username' | 'phone'; error?: string } {
  const dir = readDirectory();
  const records = Object.values(dir).filter((r) => !input.excludeUid || r.uid !== input.excludeUid);

  const usernameLower = input.username ? normalizeUserId(input.username) : '';
  if (input.username && !usernameLower) {
    return {
      ok: false,
      field: 'username',
      error: 'User ID must be 2–40 characters (letters, numbers, ., _, -) without @.',
    };
  }
  if (usernameLower) {
    const conflict = records.find((r) => r.usernameLower === usernameLower);
    if (conflict) {
      return { ok: false, field: 'username', error: 'This User ID is already taken. Choose another one.' };
    }
  }

  const phoneDigits = input.phoneNumber ? normalizePhoneDigits(input.phoneNumber) : '';
  if (input.phoneNumber && !phoneDigits) {
    return {
      ok: false,
      field: 'phone',
      error: 'Enter a valid mobile number (7–15 digits) without @.',
    };
  }
  if (phoneDigits) {
    const phoneTail = phoneDigits.length >= 10 ? phoneDigits.slice(-10) : phoneDigits;
    const conflict = records.find((r) => {
      if (!r.phoneDigits) return false;
      if (r.phoneDigits === phoneDigits) return true;
      if (phoneDigits.length >= 10 && r.phoneDigits.length >= 10) {
        return r.phoneDigits.slice(-10) === phoneTail;
      }
      return false;
    });
    if (conflict) {
      return { ok: false, field: 'phone', error: 'This mobile number is already registered to an account.' };
    }
  }

  return { ok: true };
}

export function upsertAuthDirectoryEntry(input: {
  uid: string;
  authEmail?: string;
  username?: string;
  phoneNumber?: string;
  gender?: string;
  setupCompleted?: boolean;
}): { ok: boolean; error?: string; record?: AuthDirectoryRecord } {
  const uid = String(input.uid || '').trim();
  const rawEmail = String(input.authEmail || '').trim().toLowerCase();
  if (!uid) {
    return { ok: false, error: 'Valid account identity is required.' };
  }
  if (rawEmail && !isValidEmailAddress(rawEmail)) {
    return { ok: false, error: 'Valid account email identity is required.' };
  }

  const dir = readDirectory();
  const existing = dir[uid];
  const authEmail = rawEmail || existing?.authEmail || '';
  const usernameLower = input.username !== undefined ? normalizeUserId(input.username) : existing?.usernameLower || '';
  const phoneDigits = input.phoneNumber !== undefined ? normalizePhoneDigits(input.phoneNumber) : existing?.phoneDigits || '';

  const genderCheck = input.gender !== undefined ? normalizeGender(input.gender) : { valid: true, value: existing?.gender || '' };
  if (!genderCheck.valid) {
    return { ok: false, error: 'Select a valid gender option.' };
  }

  const others = Object.values(dir).filter((r) => r.uid !== uid);

  if (usernameLower && others.some((r) => r.usernameLower === usernameLower)) {
    return { ok: false, error: 'This User ID is already in use by another account.' };
  }

  if (phoneDigits) {
    const tail = phoneDigits.length >= 10 ? phoneDigits.slice(-10) : phoneDigits;
    const phoneTaken = others.some((r) => {
      if (!r.phoneDigits) return false;
      if (r.phoneDigits === phoneDigits) return true;
      if (phoneDigits.length >= 10 && r.phoneDigits.length >= 10) {
        return r.phoneDigits.slice(-10) === tail;
      }
      return false;
    });
    if (phoneTaken) {
      return { ok: false, error: 'This mobile number is already in use by another account.' };
    }
  }

  const setupCompleted =
    typeof input.setupCompleted === 'boolean'
      ? input.setupCompleted
      : Boolean(existing?.setupCompleted);

  const record: AuthDirectoryRecord = {
    uid,
    authEmail,
    usernameLower,
    phoneDigits,
    gender: genderCheck.value,
    setupCompleted,
    updatedAtMs: Date.now(),
  };

  dir[uid] = record;
  writeDirectory(dir);
  return { ok: true, record };
}

export function getAuthDirectoryStatus(uid: string): {
  exists: boolean;
  setupCompleted: boolean;
  username: string;
  gender: string;
} {
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) {
    return { exists: false, setupCompleted: false, username: '', gender: '' };
  }
  const dir = readDirectory();
  const rec = dir[cleanUid];
  if (!rec) {
    return { exists: false, setupCompleted: false, username: '', gender: '' };
  }
  return {
    exists: true,
    setupCompleted: Boolean(rec.setupCompleted),
    username: rec.usernameLower || '',
    gender: rec.gender || '',
  };
}

export function findAuthEmailByIdentifier(rawIdentifier: string): string | null {
  const trimmed = String(rawIdentifier || '').trim();
  if (!trimmed || trimmed.length > 200) return null;

  if (trimmed.includes('@')) {
    return isValidEmailAddress(trimmed) ? trimmed.toLowerCase() : null;
  }

  const dir = readDirectory();
  const records = Object.values(dir);

  const usernameLower = normalizeUserId(trimmed);
  if (usernameLower) {
    const byUser = records.find((r) => r.usernameLower === usernameLower);
    if (byUser?.authEmail) return byUser.authEmail;
  }

  const phoneDigits = normalizePhoneDigits(trimmed);
  if (phoneDigits) {
    const exact = records.find((r) => r.phoneDigits === phoneDigits);
    if (exact?.authEmail) return exact.authEmail;

    if (phoneDigits.length >= 10) {
      const tail = phoneDigits.slice(-10);
      const tailMatches = records.filter(
        (r) => r.phoneDigits && r.phoneDigits.length >= 10 && r.phoneDigits.slice(-10) === tail
      );
      if (tailMatches.length === 1 && tailMatches[0].authEmail) {
        return tailMatches[0].authEmail;
      }
    }
  }

  return null;
}

export function countAuthDirectoryEntries(): number {
  return Object.keys(readDirectory()).length;
}

