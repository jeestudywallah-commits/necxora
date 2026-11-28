import { auth } from './firebase.js';
import {
  completeFirstLoginSetup,
  isValidPhoneWithoutAt,
  isValidUserIdWithoutAt,
  markFirstLoginSetupSeen,
} from './profile.js';
import { notifyUser } from './notifications.js';

let activeOnComplete = null;
let listenersBound = false;

function setError(id, msg) {
  const el = document.getElementById(id);
  if (el) el.textContent = msg || '';
}

function setFormAlert(msg = '', isError = true) {
  const alertEl = document.getElementById('first-setup-alert');
  if (!alertEl) return;
  const text = String(msg || '').trim();
  if (!text) {
    alertEl.hidden = true;
    alertEl.textContent = '';
    alertEl.classList.remove('error', 'success');
    return;
  }
  alertEl.hidden = false;
  alertEl.textContent = text;
  alertEl.classList.toggle('error', isError);
  alertEl.classList.toggle('success', !isError);
}

function setBusy(isBusy, activeLabel = '') {
  const saveBtn = document.getElementById('first-setup-save-btn');
  const skipBtn = document.getElementById('first-setup-skip-btn');
  if (saveBtn instanceof HTMLButtonElement) {
    if (!saveBtn.dataset.defaultLabel) saveBtn.dataset.defaultLabel = saveBtn.textContent || 'Save & Continue';
    saveBtn.disabled = isBusy;
    saveBtn.textContent = isBusy && activeLabel === 'save' ? 'Saving...' : saveBtn.dataset.defaultLabel;
  }
  if (skipBtn instanceof HTMLButtonElement) {
    if (!skipBtn.dataset.defaultLabel) skipBtn.dataset.defaultLabel = skipBtn.textContent || 'Skip for now';
    skipBtn.disabled = isBusy;
    skipBtn.textContent = isBusy && activeLabel === 'skip' ? 'Skipping...' : skipBtn.dataset.defaultLabel;
  }
}

function closeOverlay() {
  const overlay = document.getElementById('first-login-setup-overlay');
  if (!overlay) return;
  overlay.classList.remove('open');
  overlay.hidden = true;
}

function bindListenersOnce() {
  if (listenersBound) return;
  const form = document.getElementById('first-login-setup-form');
  const skipBtn = document.getElementById('first-setup-skip-btn');
  const pwToggle = document.getElementById('first-setup-toggle-pw');
  const pwInput = document.getElementById('first-setup-password');
  const userIdInput = document.getElementById('first-setup-userid');
  const phoneInput = document.getElementById('first-setup-phone');

  if (!form || !skipBtn) return;
  listenersBound = true;

  pwToggle?.addEventListener('click', () => {
    if (!(pwInput instanceof HTMLInputElement)) return;
    const show = pwInput.type === 'password';
    pwInput.type = show ? 'text' : 'password';
    pwToggle.setAttribute('aria-pressed', String(show));
    pwToggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });

  userIdInput?.addEventListener('input', () => {
    const val = userIdInput instanceof HTMLInputElement ? userIdInput.value.trim() : '';
    if (val.includes('@')) {
      setError('err-first-setup-userid', 'User ID must not contain @.');
    } else {
      setError('err-first-setup-userid', '');
    }
  });

  phoneInput?.addEventListener('input', () => {
    const val = phoneInput instanceof HTMLInputElement ? phoneInput.value.trim() : '';
    if (val.includes('@')) {
      setError('err-first-setup-phone', 'Mobile number must not contain @.');
    } else {
      setError('err-first-setup-phone', '');
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    setFormAlert('');
    setError('err-first-setup-name', '');
    setError('err-first-setup-phone', '');
    setError('err-first-setup-userid', '');
    setError('err-first-setup-gender', '');
    setError('err-first-setup-password', '');

    const displayName = document.getElementById('first-setup-name')?.value?.trim() || '';
    const rawPhone = document.getElementById('first-setup-phone')?.value?.trim() || '';
    const rawUserId = document.getElementById('first-setup-userid')?.value?.trim() || '';
    const gender = document.getElementById('first-setup-gender')?.value?.trim() || '';
    const newPassword = document.getElementById('first-setup-password')?.value || '';

    const locationLabel = document.getElementById('first-setup-location')?.value?.trim() || '';
    const accountPrivacy = document.getElementById('first-setup-privacy')?.value?.trim() || 'everyone';
    const customStatus = document.getElementById('first-setup-status')?.value?.trim() || '';
    const website = document.getElementById('first-setup-website')?.value?.trim() || '';
    const interestsRaw = document.getElementById('first-setup-interests')?.value || '';
    const interests = interestsRaw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 20);
    const bio = document.getElementById('first-setup-bio')?.value?.trim() || '';

    let hasError = false;
    if (displayName.length < 2) {
      setError('err-first-setup-name', 'Name must be at least 2 characters.');
      hasError = true;
    }
    if (rawPhone.includes('@')) {
      setError('err-first-setup-phone', 'Mobile number must not contain @.');
      hasError = true;
    } else if (!isValidPhoneWithoutAt(rawPhone)) {
      setError('err-first-setup-phone', 'Enter a valid 7–15 digit mobile number without @.');
      hasError = true;
    }
    if (rawUserId.includes('@')) {
      setError('err-first-setup-userid', 'User ID must not contain @.');
      hasError = true;
    } else if (!isValidUserIdWithoutAt(rawUserId)) {
      setError('err-first-setup-userid', 'User ID must be 2–40 characters (letters, numbers, ., _, -) without @.');
      hasError = true;
    }
    if (!gender) {
      setError('err-first-setup-gender', 'Please select your gender.');
      hasError = true;
    }
    if (newPassword.length > 0 && newPassword.length < 6) {
      setError('err-first-setup-password', 'New password must be at least 6 characters, or leave blank.');
      hasError = true;
    }
    if (hasError) return;

    const user = auth.currentUser;
    if (!user) {
      setFormAlert('Your session expired. Please sign in again.');
      return;
    }

    setBusy(true, 'save');
    try {
      const result = await completeFirstLoginSetup(user, {
        skip: false,
        displayName,
        phoneNumber: rawPhone,
        username: rawUserId,
        gender,
        newPassword,
        locationLabel,
        accountPrivacy,
        customStatus,
        website,
        interests,
        bio,
      });
      closeOverlay();
      notifyUser('Account setup saved! Welcome to NEXORA.', 'success');
      if (typeof activeOnComplete === 'function') {
        activeOnComplete(result);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not save account setup. Please try again.';
      const lower = message.toLowerCase();
      if (lower.includes('mobile') || lower.includes('phone')) {
        setError('err-first-setup-phone', message);
      } else if (lower.includes('user id')) {
        setError('err-first-setup-userid', message);
      } else if (lower.includes('password')) {
        setError('err-first-setup-password', message);
      } else if (lower.includes('gender')) {
        setError('err-first-setup-gender', message);
      } else if (lower.includes('name')) {
        setError('err-first-setup-name', message);
      } else {
        setFormAlert(message, true);
      }
    } finally {
      setBusy(false);
    }
  });

  skipBtn.addEventListener('click', async () => {
    setFormAlert('');
    const user = auth.currentUser;
    if (!user) {
      closeOverlay();
      return;
    }
    setBusy(true, 'skip');
    try {
      const result = await completeFirstLoginSetup(user, { skip: true });
      closeOverlay();
      notifyUser('Setup skipped. You can update your profile anytime.', 'info');
      if (typeof activeOnComplete === 'function') {
        activeOnComplete(result);
      }
    } catch {
      closeOverlay();
    } finally {
      setBusy(false);
    }
  });
}

export function openFirstLoginSetupModal(fbUser, loadedProfile, onComplete) {
  const overlay = document.getElementById('first-login-setup-overlay');
  if (!overlay) return;

  activeOnComplete = typeof onComplete === 'function' ? onComplete : null;
  bindListenersOnce();

  setFormAlert('');
  setError('err-first-setup-name', '');
  setError('err-first-setup-phone', '');
  setError('err-first-setup-userid', '');
  setError('err-first-setup-gender', '');
  setError('err-first-setup-password', '');
  setBusy(false);

  const nameEl = document.getElementById('first-setup-name');
  const phoneEl = document.getElementById('first-setup-phone');
  const userIdEl = document.getElementById('first-setup-userid');
  const genderEl = document.getElementById('first-setup-gender');
  const pwEl = document.getElementById('first-setup-password');
  const locationEl = document.getElementById('first-setup-location');
  const privacyEl = document.getElementById('first-setup-privacy');
  const statusEl = document.getElementById('first-setup-status');
  const websiteEl = document.getElementById('first-setup-website');
  const interestsEl = document.getElementById('first-setup-interests');
  const bioEl = document.getElementById('first-setup-bio');

  if (nameEl instanceof HTMLInputElement) {
    const prefilledName =
      fbUser?.displayName ||
      (!loadedProfile?.isNewUserDoc &&
      loadedProfile?.displayName &&
      loadedProfile.displayName !== 'NEXORA Member'
        ? loadedProfile.displayName
        : '');
    nameEl.value = prefilledName;
  }

  if (phoneEl instanceof HTMLInputElement) {
    phoneEl.value = loadedProfile?.phoneNumber || fbUser?.phoneNumber || '';
  }

  if (userIdEl instanceof HTMLInputElement) {
    const prefilledUserId =
      !loadedProfile?.isNewUserDoc &&
      loadedProfile?.username &&
      !String(loadedProfile.username).startsWith('nx_')
        ? loadedProfile.username
        : '';
    userIdEl.value = prefilledUserId;
  }

  if (genderEl instanceof HTMLSelectElement) {
    genderEl.value = loadedProfile?.gender || '';
  }

  if (pwEl instanceof HTMLInputElement) {
    pwEl.value = '';
    pwEl.type = 'password';
  }

  if (locationEl instanceof HTMLInputElement) {
    locationEl.value = loadedProfile?.locationLabel || '';
  }

  if (privacyEl instanceof HTMLSelectElement) {
    privacyEl.value = loadedProfile?.accountPrivacy || 'everyone';
  }

  if (statusEl instanceof HTMLInputElement) {
    statusEl.value = loadedProfile?.customStatus && loadedProfile.customStatus !== 'Active on NEXORA'
      ? loadedProfile.customStatus
      : '';
  }

  if (websiteEl instanceof HTMLInputElement) {
    websiteEl.value = loadedProfile?.website || '';
  }

  if (interestsEl instanceof HTMLInputElement) {
    interestsEl.value = Array.isArray(loadedProfile?.interests) ? loadedProfile.interests.join(', ') : '';
  }

  if (bioEl instanceof HTMLTextAreaElement) {
    bioEl.value = loadedProfile?.bio && loadedProfile.bio !== 'Connect. Create. Share.'
      ? loadedProfile.bio
      : '';
  }

  overlay.hidden = false;
  overlay.classList.add('open');
  markFirstLoginSetupSeen(fbUser);

  if (nameEl instanceof HTMLInputElement) {
    setTimeout(() => nameEl.focus(), 40);
  }
}
