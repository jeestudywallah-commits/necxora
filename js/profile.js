import { updatePassword, updateProfile } from 'firebase/auth';
import { doc, enableNetwork, getDoc, setDoc, updateDoc, serverTimestamp } from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from './firebase.js';
import { sanitizeSafeUrl, isProfileAlreadyComplete, shouldShowFirstLoginSetup } from './social_utils.js';

export const ALLOWED_GENDERS = new Set(['', 'male', 'female', 'non_binary', 'other', 'prefer_not_to_say']);

export function isValidUserIdWithoutAt(raw) {
  const val = String(raw || '').trim();
  return !val.includes('@') && /^[a-zA-Z0-9._-]{2,40}$/.test(val);
}

export function normalizePhoneDigits(raw) {
  const val = String(raw || '').trim();
  if (!val || val.includes('@') || /[a-zA-Z]/.test(val)) return '';
  const digits = val.replace(/[^\d]/g, '');
  if (digits.length < 7 || digits.length > 15) return '';
  return digits;
}

export function isValidPhoneWithoutAt(raw) {
  return Boolean(normalizePhoneDigits(raw));
}

export function formatGenderLabel(val) {
  switch (String(val || '').toLowerCase()) {
    case 'male':
      return 'Male';
    case 'female':
      return 'Female';
    case 'non_binary':
      return 'Non-binary';
    case 'other':
      return 'Other';
    case 'prefer_not_to_say':
      return 'Prefer not to say';
    default:
      return '';
  }
}

export function hasLocalFirstLoginSetupDone(uid) {
  if (!uid || typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(`nx_first_login_setup_done:${uid}`) === '1';
  } catch {
    return false;
  }
}

export function markLocalFirstLoginSetupDone(uid) {
  if (!uid || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(`nx_first_login_setup_done:${uid}`, '1');
    localStorage.setItem(`nx_first_login_setup_shown:${uid}`, '1');
  } catch {}
}

export function hasLocalFirstLoginSetupShown(uid) {
  if (!uid || typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(`nx_first_login_setup_shown:${uid}`) === '1';
  } catch {
    return false;
  }
}

export function markLocalFirstLoginSetupShown(uid) {
  if (!uid || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(`nx_first_login_setup_shown:${uid}`, '1');
  } catch {}
}

export function markFirstLoginSetupSeen(user) {
  const uid = user?.uid;
  if (!uid) return;
  markLocalFirstLoginSetupShown(uid);
  syncAuthDirectoryEntry(user, { setupCompleted: true }).catch(() => {});
  updateDoc(doc(db, 'users', uid), {
    onboardingCompleted: true,
    updatedAt: serverTimestamp(),
  }).catch(() => {});
}

async function fetchAuthDirectorySetupStatus(user) {
  if (!user || typeof fetch !== 'function' || typeof user.getIdToken !== 'function') return null;
  try {
    const token = await user.getIdToken();
    const res = await fetch('/api/auth/setup-status', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function syncAuthDirectoryEntry(user, payload) {
  if (!user || typeof fetch !== 'function' || typeof user.getIdToken !== 'function') {
    return { ok: true, data: null };
  }
  try {
    const token = await user.getIdToken();
    const res = await fetch('/api/auth/register-identifier', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

export function sanitizeHandle(raw, seed = '') {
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

export function getInitials(name) {
  const cleaned = String(name || '').trim();
  if (!cleaned) return 'NX';

  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const chars1 = Array.from(parts[0]);
    const chars2 = Array.from(parts[1]);
    const init = ((chars1[0] || '') + (chars2[0] || '')).toUpperCase().trim();
    return init.length >= 1 ? init.slice(0, 4) : 'NX';
  }

  const chars = Array.from(cleaned);
  const init = chars.slice(0, 2).join('').toUpperCase().trim();
  return init.length >= 1 ? init.slice(0, 4) : 'NX';
}

export async function ensureUserProfile(user, extra = {}) {
  if (!user?.uid) return null;
  const userPath = `users/${user.uid}`;
  const userRef = doc(db, 'users', user.uid);
  const fromSignup = Boolean(extra.fromSignup || extra.onboardingCompleted === true);

  const fallbackName =
    extra.displayName ||
    user.displayName ||
    (user.email ? user.email.split('@')[0] : '') ||
    (user.phoneNumber ? `Member ${user.phoneNumber.slice(-4)}` : 'NEXORA Member');

  const rawDisplay = Array.from(String(fallbackName).trim()).slice(0, 50).join('');
  const displayName = rawDisplay || 'NEXORA Member';
  const username = sanitizeHandle(extra.username || user.email?.split('@')[0] || displayName, user.uid);
  const initials = getInitials(displayName);
  const avatar = String(user.photoURL || '').slice(0, 200000);

  let publicProfile = null;
  let isNewUserDoc = false;

  // 1. Fetch or create public user document
  try {
    let snap;
    try {
      snap = await getDoc(userRef);
    } catch (readErr) {
      const errMsg = String(readErr?.message || '').toLowerCase();
      if (errMsg.includes('client is offline') || errMsg.includes('unavailable')) {
        await enableNetwork(db).catch(() => {});
        snap = await getDoc(userRef);
      } else {
        throw readErr;
      }
    }

    if (!snap.exists()) {
      isNewUserDoc = true;
      publicProfile = {
        id: user.uid,
        username,
        displayName,
        initials,
        avatar,
        coverPhoto: '',
        bio: String(extra.bio || 'Connect. Create. Share.').slice(0, 500),
        website: sanitizeSafeUrl(extra.website || '').slice(0, 200),
        locationLabel: String(extra.locationLabel || '').slice(0, 100),
        interests: Array.isArray(extra.interests) ? extra.interests.slice(0, 20) : [],
        status: 'online',
        customStatus: String(extra.customStatus || 'Active on NEXORA').slice(0, 200),
        accountPrivacy: 'everyone',
        onboardingCompleted: Boolean(fromSignup),
        followersCount: 0,
        followingCount: 0,
        postsCount: 0,
        lastSeenMs: Date.now(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };
      await setDoc(userRef, publicProfile);
    } else {
      publicProfile = snap.data() || {};
      const legacyDisplay = String(
        publicProfile.displayName || publicProfile.name || publicProfile.fullName || displayName
      ).trim().slice(0, 120);
      const legacyUser = sanitizeHandle(
        publicProfile.username || publicProfile.userId || publicProfile.handle || username,
        user.uid
      );
      const legacyAvatar = String(publicProfile.avatar || publicProfile.photoURL || publicProfile.photoUrl || avatar || '').slice(0, 200000);
      const patch = { lastSeenMs: Date.now(), updatedAt: serverTimestamp() };
      if (!publicProfile.id) {
        patch.id = user.uid;
        publicProfile.id = user.uid;
      }
      if (!publicProfile.displayName && legacyDisplay) {
        patch.displayName = legacyDisplay;
        publicProfile.displayName = legacyDisplay;
      }
      if (!publicProfile.username && legacyUser) {
        patch.username = legacyUser;
        publicProfile.username = legacyUser;
      }
      if (!publicProfile.initials) {
        patch.initials = getInitials(legacyDisplay);
        publicProfile.initials = patch.initials;
      }
      if (legacyAvatar && !publicProfile.avatar) {
        patch.avatar = legacyAvatar;
        publicProfile.avatar = legacyAvatar;
      }
      if (!publicProfile.status || publicProfile.status === 'offline') {
        patch.status = 'online';
        publicProfile.status = 'online';
      }
      if (fromSignup && publicProfile.onboardingCompleted !== true) {
        patch.onboardingCompleted = true;
        publicProfile.onboardingCompleted = true;
      }
      updateDoc(userRef, patch).catch(() => {});
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath, { silent: true });
    isNewUserDoc = true;
    publicProfile = {
      id: user.uid,
      username,
      displayName,
      initials,
      avatar,
      coverPhoto: '',
      bio: String(extra.bio || 'Connect. Create. Share.').slice(0, 500),
      website: sanitizeSafeUrl(extra.website || '').slice(0, 200),
      locationLabel: String(extra.locationLabel || '').slice(0, 100),
      interests: Array.isArray(extra.interests) ? extra.interests.slice(0, 20) : [],
      status: 'online',
      customStatus: String(extra.customStatus || 'Active on NEXORA').slice(0, 200),
      accountPrivacy: 'everyone',
      onboardingCompleted: Boolean(fromSignup),
    };
  }

  // 2. Isolate PII under subcollection /users/{uid}/private/info
  const isSyntheticEmail = String(user.email || '').toLowerCase().endsWith('@nexora.local');
  const publicEmail = isSyntheticEmail ? '' : String(user.email || '').slice(0, 200);
  let resolvedPhone = String(
    extra.phoneNumber ||
      user.phoneNumber ||
      publicProfile?.phoneNumber ||
      publicProfile?.phone ||
      publicProfile?.mobile ||
      ''
  ).slice(0, 40);

  try {
    const privateRef = doc(db, 'users', user.uid, 'private', 'info');
    if (!resolvedPhone) {
      const privSnap = await getDoc(privateRef).catch(() => null);
      if (privSnap?.exists() && privSnap.data()?.phoneNumber) {
        resolvedPhone = String(privSnap.data().phoneNumber).slice(0, 40);
      }
    }
    const privatePatch = {
      email: publicEmail,
      authProvider: String(user.providerData?.[0]?.providerId || 'password').slice(0, 80),
      updatedAt: serverTimestamp(),
    };
    if (resolvedPhone) {
      privatePatch.phoneNumber = resolvedPhone;
    }
    await setDoc(privateRef, privatePatch, { merge: true });
  } catch (privateErr) {
    console.warn('Non-fatal: could not synchronize private user info:', privateErr);
  }

  // 3. Check & synchronize server auth directory for User ID / mobile login & first-login setup status
  let effectiveUsername = publicProfile?.username || username;
  const preSyncStatus = fromSignup ? { exists: true, setupCompleted: true, gender: '' } : await fetchAuthDirectorySetupStatus(user);

  const syncPayload = {
    username: effectiveUsername,
    ...(resolvedPhone ? { phoneNumber: resolvedPhone } : {}),
    ...(fromSignup ? { setupCompleted: true } : {}),
  };
  let syncRes = await syncAuthDirectoryEntry(user, syncPayload);
  if (!syncRes.ok && syncRes.status === 409) {
    const fallbackHandle = sanitizeHandle(`${effectiveUsername}_${String(user.uid).slice(0, 4)}`, user.uid);
    syncRes = await syncAuthDirectoryEntry(user, {
      ...syncPayload,
      username: fallbackHandle,
    });
    if (syncRes.ok) {
      effectiveUsername = fallbackHandle;
    }
  }

  if (fromSignup) {
    markLocalFirstLoginSetupDone(user.uid);
  }

  const serverSetupDone = Boolean(
    fromSignup ||
      preSyncStatus?.setupCompleted ||
      syncRes?.data?.setupCompleted
  );
  const localSetupDone = hasLocalFirstLoginSetupDone(user.uid);
  const localSetupShown = hasLocalFirstLoginSetupShown(user.uid);
  const firestoreSetupDone = publicProfile?.onboardingCompleted === true;
  const resolvedGender = String(publicProfile?.gender || preSyncStatus?.gender || syncRes?.data?.gender || '');

  const profileAlreadyComplete = isProfileAlreadyComplete(publicProfile, {
    displayName: publicProfile?.displayName || displayName,
    username: effectiveUsername,
    gender: resolvedGender,
    phoneNumber: resolvedPhone,
  });

  if (profileAlreadyComplete) {
    markLocalFirstLoginSetupDone(user.uid);
    if (!serverSetupDone) {
      syncAuthDirectoryEntry(user, { setupCompleted: true }).catch(() => {});
    }
    if (!firestoreSetupDone && !isNewUserDoc) {
      updateDoc(userRef, {
        onboardingCompleted: true,
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }
  }

  const needsFirstLoginSetup = shouldShowFirstLoginSetup({
    fromSignup,
    firestoreSetupDone,
    serverSetupDone,
    localSetupDone,
    localSetupShown,
    profileAlreadyComplete,
    isNewUserDoc,
    onboardingCompleted: publicProfile?.onboardingCompleted,
    preSyncStatus,
  });

  return {
    ...publicProfile,
    id: user.uid,
    displayName: publicProfile?.displayName || displayName,
    username: effectiveUsername,
    initials: publicProfile?.initials || initials,
    avatar: publicProfile?.avatar || avatar,
    coverPhoto: publicProfile?.coverPhoto || '',
    website: publicProfile?.website || '',
    locationLabel: publicProfile?.locationLabel || '',
    interests: Array.isArray(publicProfile?.interests) ? publicProfile.interests : [],
    accountPrivacy: publicProfile?.accountPrivacy || 'everyone',
    gender: resolvedGender,
    onboardingCompleted: !needsFirstLoginSetup,
    needsFirstLoginSetup,
    isNewUserDoc,
    followersCount: Math.max(0, Number(publicProfile?.followersCount || 0)),
    followingCount: Math.max(0, Number(publicProfile?.followingCount || 0)),
    postsCount: Math.max(0, Number(publicProfile?.postsCount || 0)),
    email: publicEmail,
    phoneNumber: resolvedPhone,
    emailVerified: Boolean(user.emailVerified),
    verified: Boolean(publicProfile?.verified),
    suspended: Boolean(publicProfile?.suspended),
  };
}

export async function completeFirstLoginSetup(user, options = {}) {
  if (!user?.uid) {
    throw new Error('You are not signed in right now.');
  }

  const userRef = doc(db, 'users', user.uid);
  const skip = Boolean(options.skip);

  if (skip) {
    await updateDoc(userRef, {
      onboardingCompleted: true,
      updatedAt: serverTimestamp(),
    }).catch(() => {});
    await syncAuthDirectoryEntry(user, { setupCompleted: true });
    markLocalFirstLoginSetupDone(user.uid);
    return { skipped: true, setupCompleted: true };
  }

  const cleanName = Array.from(String(options.displayName || '').trim()).slice(0, 50).join('');
  if (cleanName.length < 2) {
    throw new Error('Name must be at least 2 characters.');
  }

  const rawPhone = String(options.phoneNumber || '').trim();
  if (rawPhone.includes('@')) {
    throw new Error('Mobile number must not contain @.');
  }
  const cleanPhone = normalizePhoneDigits(rawPhone);
  if (!cleanPhone) {
    throw new Error('Enter a valid 7–15 digit mobile number without @.');
  }

  const rawUserId = String(options.username || '').trim();
  if (rawUserId.includes('@')) {
    throw new Error('User ID must not contain @.');
  }
  if (!isValidUserIdWithoutAt(rawUserId)) {
    throw new Error('User ID must be 2–40 characters (letters, numbers, ., _, -) without @.');
  }
  const cleanUserId = rawUserId.toLowerCase();

  const cleanGender = String(options.gender || '').trim().toLowerCase();
  if (!cleanGender || !ALLOWED_GENDERS.has(cleanGender)) {
    throw new Error('Please select your gender.');
  }

  const cleanPassword = String(options.newPassword || '');
  if (cleanPassword.length > 0 && cleanPassword.length < 6) {
    throw new Error('New password must be at least 6 characters, or leave blank to keep your current password.');
  }

  const cleanBio = String(options.bio || '').trim().slice(0, 500);
  const cleanLocation = String(options.locationLabel || '').trim().slice(0, 100);
  const cleanWebsite = options.website ? sanitizeSafeUrl(options.website).slice(0, 200) : '';
  const cleanStatus = String(options.customStatus || '').trim().slice(0, 200);
  const cleanPrivacy = ['everyone', 'requests_only', 'private'].includes(options.accountPrivacy)
    ? options.accountPrivacy
    : 'everyone';
  const cleanInterests = Array.isArray(options.interests)
    ? options.interests.map((t) => String(t || '').trim().slice(0, 40)).filter(Boolean).slice(0, 20)
    : [];

  // 1. Validate User ID and Mobile number uniqueness before applying any mutations
  if (typeof fetch === 'function' && typeof user.getIdToken === 'function') {
    const token = await user.getIdToken();
    const checkRes = await fetch('/api/auth/check-signup-identifiers', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ username: cleanUserId, phoneNumber: cleanPhone }),
    });
    const checkData = await checkRes.json().catch(() => ({}));
    if (!checkRes.ok) {
      throw new Error(checkData?.error || 'This User ID or mobile number is already taken.');
    }
  }

  // 2. Update password only if the user opted to set a new one
  if (cleanPassword.length >= 6) {
    try {
      await updatePassword(user, cleanPassword);
    } catch (err) {
      const code = String(err?.code || '');
      if (code.includes('requires-recent-login')) {
        throw new Error('For security, leave password blank or sign out and sign back in to set a new password.');
      }
      throw new Error('Could not update password. Choose a stronger password (at least 6 characters).');
    }
  }

  // 3. Persist Name, Mobile number (private + directory), User ID, Gender & Social details
  const initials = getInitials(cleanName);
  await updateProfile(user, { displayName: cleanName }).catch(() => {});

  const regRes = await syncAuthDirectoryEntry(user, {
    username: cleanUserId,
    phoneNumber: cleanPhone,
    gender: cleanGender,
    setupCompleted: true,
  });
  if (!regRes.ok && regRes.status === 409) {
    throw new Error(regRes.data?.error || 'This User ID or mobile number is already taken.');
  }

  try {
    const privateRef = doc(db, 'users', user.uid, 'private', 'info');
    await setDoc(
      privateRef,
      {
        phoneNumber: cleanPhone,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  } catch (privErr) {
    console.warn('Non-fatal: could not sync private mobile number:', privErr);
  }

  const publicPatch = {
    displayName: cleanName,
    username: cleanUserId,
    initials,
    accountPrivacy: cleanPrivacy,
    lastSeenMs: Date.now(),
    updatedAt: serverTimestamp(),
  };
  if (cleanBio) publicPatch.bio = cleanBio;
  if (cleanLocation) publicPatch.locationLabel = cleanLocation;
  if (cleanWebsite) publicPatch.website = cleanWebsite;
  if (cleanStatus) publicPatch.customStatus = cleanStatus;
  if (cleanInterests.length > 0) publicPatch.interests = cleanInterests;

  await updateDoc(userRef, publicPatch).catch(() => {});

  // Best-effort write for extended fields (succeeds once updated firestore.rules are published)
  await updateDoc(userRef, {
    gender: cleanGender,
    onboardingCompleted: true,
    updatedAt: serverTimestamp(),
  }).catch(() => {});

  markLocalFirstLoginSetupDone(user.uid);

  return {
    skipped: false,
    setupCompleted: true,
    displayName: cleanName,
    phoneNumber: cleanPhone,
    username: cleanUserId,
    initials,
    gender: cleanGender,
    accountPrivacy: cleanPrivacy,
    ...(cleanBio ? { bio: cleanBio } : {}),
    ...(cleanLocation ? { locationLabel: cleanLocation } : {}),
    ...(cleanWebsite ? { website: cleanWebsite } : {}),
    ...(cleanStatus ? { customStatus: cleanStatus } : {}),
    ...(cleanInterests.length > 0 ? { interests: cleanInterests } : {}),
  };
}

export async function loadUserProfile(uid) {
  const path = `users/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    return snap.exists() ? snap.data() : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
    return null;
  }
}

export async function updateUserProfile(uid, updates) {
  const path = `users/${uid}`;
  try {
    const rawDisplay = Array.from(String(updates.displayName || '').trim()).slice(0, 50).join('');
    const displayName = rawDisplay || 'NEXORA Member';
    const username = sanitizeHandle(updates.username || displayName, uid);
    const initials = getInitials(displayName);
    const privacy = ['everyone', 'requests_only', 'private'].includes(updates.accountPrivacy)
      ? updates.accountPrivacy
      : 'everyone';
    const cleanGender =
      updates.gender !== undefined && ALLOWED_GENDERS.has(String(updates.gender || '').trim().toLowerCase())
        ? String(updates.gender || '').trim().toLowerCase()
        : undefined;

    if (auth.currentUser && displayName) {
      await updateProfile(auth.currentUser, { displayName }).catch(() => {});
    }

    const cleanWebsite = updates.website !== undefined ? sanitizeSafeUrl(updates.website).slice(0, 200) : undefined;
    const cleanLocation =
      updates.locationLabel !== undefined ? String(updates.locationLabel || '').trim().slice(0, 100) : undefined;
    const cleanInterests = Array.isArray(updates.interests)
      ? updates.interests
          .map((t) => String(t || '').trim().slice(0, 40))
          .filter(Boolean)
          .slice(0, 20)
      : undefined;

    const payload = {
      displayName,
      username,
      initials,
      bio: String(updates.bio || '').slice(0, 500),
      status: updates.status || 'online',
      customStatus: String(updates.customStatus || '').slice(0, 200),
      accountPrivacy: privacy,
      lastSeenMs: Date.now(),
      updatedAt: serverTimestamp(),
    };
    if (cleanWebsite !== undefined) payload.website = cleanWebsite;
    if (cleanLocation !== undefined) payload.locationLabel = cleanLocation;
    if (cleanInterests !== undefined) payload.interests = cleanInterests;
    if (typeof updates.avatar === 'string') {
      payload.avatar = sanitizeSafeUrl(updates.avatar).slice(0, 200000);
    }
    if (typeof updates.coverPhoto === 'string') {
      payload.coverPhoto = sanitizeSafeUrl(updates.coverPhoto).slice(0, 300000);
    }

    await updateDoc(doc(db, 'users', uid), payload);

    const cleanPhone =
      updates.phoneNumber !== undefined && String(updates.phoneNumber || '').trim()
        ? normalizePhoneDigits(updates.phoneNumber)
        : updates.phoneNumber === ''
          ? ''
          : undefined;

    if (cleanGender !== undefined) {
      updateDoc(doc(db, 'users', uid), { gender: cleanGender, updatedAt: serverTimestamp() }).catch(() => {});
    }

    const shouldMarkSetupDone =
      Boolean(updates.markSetupCompleted) ||
      isProfileAlreadyComplete(payload, {
        gender: cleanGender,
        phoneNumber: cleanPhone,
      });

    if (shouldMarkSetupDone) {
      markLocalFirstLoginSetupDone(uid);
      updateDoc(doc(db, 'users', uid), {
        onboardingCompleted: true,
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }

    if (cleanPhone) {
      setDoc(
        doc(db, 'users', uid, 'private', 'info'),
        { phoneNumber: cleanPhone, updatedAt: serverTimestamp() },
        { merge: true }
      ).catch(() => {});
    }

    if (auth.currentUser && typeof fetch === 'function') {
      auth.currentUser
        .getIdToken()
        .then((token) =>
          fetch('/api/auth/register-identifier', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              username,
              ...(cleanPhone ? { phoneNumber: cleanPhone } : {}),
              ...(cleanGender !== undefined ? { gender: cleanGender } : {}),
              ...(shouldMarkSetupDone ? { setupCompleted: true } : {}),
            }),
          })
        )
        .catch(() => {});
    }

    return {
      displayName,
      username,
      initials,
      accountPrivacy: privacy,
      ...(cleanPhone ? { phoneNumber: cleanPhone } : {}),
      ...(cleanGender !== undefined ? { gender: cleanGender } : {}),
      ...(cleanWebsite !== undefined ? { website: cleanWebsite } : {}),
      ...(cleanLocation !== undefined ? { locationLabel: cleanLocation } : {}),
      ...(cleanInterests !== undefined ? { interests: cleanInterests } : {}),
      ...(typeof payload.avatar === 'string' ? { avatar: payload.avatar } : {}),
      ...(typeof payload.coverPhoto === 'string' ? { coverPhoto: payload.coverPhoto } : {}),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
    return null;
  }
}

export function getCartoonAvatarSvg(userId, displayName, size = 40) {
  const hash = Array.from(String(userId || 'nx')).reduce((acc, char) => acc + char.charCodeAt(0), 0);
  const palettes = [
    ['#FF7A2F', '#FFB03A', '#111D33'],
    ['#2563EB', '#38BDF8', '#0B1424'],
    ['#16A34A', '#4ADE80', '#064E3B'],
    ['#3868CE', '#4777DF', '#1D232C'],
    ['#C49A52', '#E0B873', '#242B35'],
  ];
  const palette = palettes[hash % palettes.length];
  const initials = getInitials(displayName || 'Member');
  const monsterType = hash % 3;

  let innerArt = '';
  if (monsterType === 0) {
    innerArt = `<rect x="8" y="8" width="24" height="20" rx="6" fill="${palette[1]}"/><circle cx="16" cy="16" r="3" fill="#ffffff"/><circle cx="24" cy="16" r="3" fill="#ffffff"/><circle cx="16" cy="16" r="1.2" fill="#0b1424"/><circle cx="24" cy="16" r="1.2" fill="#0b1424"/><rect x="15" y="22" width="10" height="3" rx="1.5" fill="#ffffff"/><line x1="20" y1="8" x2="20" y2="4" stroke="${palette[1]}" stroke-width="2"/><circle cx="20" cy="3" r="2" fill="${palette[0]}"/>`;
  } else if (monsterType === 1) {
    innerArt = `<circle cx="20" cy="20" r="14" fill="${palette[1]}"/><circle cx="14" cy="17" r="3.5" fill="#ffffff"/><circle cx="26" cy="17" r="3.5" fill="#ffffff"/><circle cx="14" cy="17" r="1.5" fill="#0b1424"/><circle cx="26" cy="17" r="1.5" fill="#0b1424"/><path d="M15 24 Q20 28 25 24" stroke="#ffffff" stroke-width="2" fill="none" stroke-linecap="round"/><polygon points="10,8 14,13 16,10" fill="${palette[0]}"/><polygon points="30,8 26,13 24,10" fill="${palette[0]}"/>`;
  } else {
    innerArt = `<circle cx="20" cy="20" r="15" fill="${palette[1]}"/><text x="20" y="25" text-anchor="middle" fill="#ffffff" font-weight="800" font-size="14" font-family="system-ui">${initials}</text><circle cx="12" cy="12" r="2" fill="${palette[0]}"/><circle cx="28" cy="28" r="2" fill="${palette[0]}"/>`;
  }

  return `<svg width="${size}" height="${size}" viewBox="0 0 40 40" fill="none" xmlns="http://www.w3.org/2000/svg" class="cartoon-avatar-svg" style="border-radius:50%;background:linear-gradient(135deg, ${palette[0]}, ${palette[2]});box-shadow:0 2px 8px rgba(0,0,0,0.2);flex-shrink:0;">${innerArt}</svg>`;
}

export function renderUserAvatarHtml(userObj, size = 36) {
  const safeAvatar = sanitizeSafeUrl(userObj?.avatar || '');
  if (safeAvatar) {
    const escaped = safeAvatar.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const safeSize = Math.max(16, Math.min(240, Number(size) || 36));
    return `<img src="${escaped}" alt="" style="width:${safeSize}px;height:${safeSize}px;border-radius:50%;object-fit:cover;flex-shrink:0;" />`;
  }
  return getCartoonAvatarSvg(userObj?.id || userObj?.userId || 'nx', userObj?.displayName || 'Member', size);
}

export async function syncFirebaseUsersFromServer(user) {
  if (!user || typeof user.getIdToken !== 'function') {
    return { ok: false, error: 'Sign in required.' };
  }
  const token = await user.getIdToken();
  const res = await fetch('/api/auth/sync-firebase-users', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, ...data };
}

export async function importFirebaseUsersFromJson(user, rawJsonOrArray) {
  if (!user || typeof user.getIdToken !== 'function') {
    return { ok: false, error: 'Sign in required.' };
  }
  const token = await user.getIdToken();
  const res = await fetch('/api/auth/import-firebase-users', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(Array.isArray(rawJsonOrArray) ? { users: rawJsonOrArray } : rawJsonOrArray),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, ...data };
}


