import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  sendEmailVerification,
  sendPasswordResetEmail,
  verifyPasswordResetCode,
  confirmPasswordReset,
  onAuthStateChanged,
  signOut,
  signInWithPopup,
} from 'firebase/auth';
import { auth, googleProvider } from './firebase.js';
import { ensureUserProfile, markLocalFirstLoginSetupDone } from './profile.js';
import { formatFriendlyError, notifyUser } from './notifications.js';
import { initThemeSync } from './theme.js';
import {
  getPostAuthDestination,
  isUserVerified,
  redirectIfAuthenticated,
  resolveVerifiedSession,
} from './session.js';

initThemeSync();

let authFlowInProgress = false;

function formatFirebaseAuthError(err) {
  return formatFriendlyError(err, 'You cannot enter right now. Please try again in a moment.');
}

function showAlert(msg, isSuccess = false) {
  const safeMsg = String(msg || '').trim();
  const el = document.getElementById('form-alert');
  if (el) {
    el.textContent = safeMsg;
    el.classList.add('visible');
    el.classList.toggle('success', isSuccess);
  }
  if (!isSuccess && safeMsg) {
    notifyUser(safeMsg, 'error');
  }
}

function clearAlert() {
  const el = document.getElementById('form-alert');
  if (!el) return;
  el.textContent = '';
  el.classList.remove('visible', 'success');
}

function setFieldError(id, msg) {
  const el = document.getElementById(id);
  if (el) el.textContent = msg;
}

function setButtonBusy(btn, busy, busyLabel = 'Processing...') {
  if (!btn) return;
  if (busy) {
    if (!btn.dataset.originalHtml) {
      btn.dataset.originalHtml = btn.innerHTML;
    }
    btn.disabled = true;
    btn.innerHTML = `<span class="nx-spinner" aria-hidden="true"></span><span>${busyLabel}</span>`;
    btn.style.display = 'inline-flex';
    btn.style.alignItems = 'center';
    btn.style.justifyContent = 'center';
    btn.style.gap = '8px';
  } else {
    btn.disabled = false;
    if (btn.dataset.originalHtml) {
      btn.innerHTML = btn.dataset.originalHtml;
    }
  }
}

async function checkRateLimit(kind, identifier) {
  try {
    const res = await fetch('/api/auth/rate-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, identifier }),
    });
    if (res.status === 429) {
      throw new Error('Site is busy right now. Please wait a moment before retrying.');
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('Site is busy')) throw err;
  }
}

function isValidEmailFormat(val) {
  return val.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val);
}

function isValidUserIdWithoutAt(val) {
  return !val.includes('@') && /^[a-zA-Z0-9._-]{2,40}$/.test(val);
}

function normalizePhoneInput(val) {
  if (!val || val.includes('@') || /[a-zA-Z]/.test(val)) return '';
  const digits = val.replace(/[^\d]/g, '');
  if (digits.length < 7 || digits.length > 15) return '';
  return digits;
}

function initPasswordToggles() {
  document.querySelectorAll('.toggle-password[data-toggle-for]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-toggle-for');
      const input = targetId ? document.getElementById(targetId) : null;
      if (!(input instanceof HTMLInputElement)) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', String(show));
      btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
  });
}

function initGoogleAuthFlow() {
  const btn = document.getElementById('google-signin-btn');
  if (!btn) return;

  btn.addEventListener('click', async () => {
    clearAlert();
    setButtonBusy(btn, true, 'Connecting...');
    authFlowInProgress = true;
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      try {
        await ensureUserProfile(cred.user);
      } catch (profileErr) {
        console.warn('Profile sync note:', profileErr);
      }
      showAlert('Signed in with Google! Opening NEXORA...', true);
      window.location.replace(getPostAuthDestination('/app.html'));
    } catch (err) {
      authFlowInProgress = false;
      const code = String(err?.code || '').toLowerCase();
      if (code === 'auth/account-exists-with-different-credential') {
        showAlert('An account with this email already exists. Please sign in with your password instead.');
      } else {
        showAlert(formatFirebaseAuthError(err));
      }
      setButtonBusy(btn, false);
    }
  });
}

function initPasswordLoginFlow() {
  const form = document.getElementById('password-login-form');
  if (!form) return;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    setFieldError('err-identifier', '');
    setFieldError('err-password', '');

    const rawIdentifier = document.getElementById('auth-identifier')?.value?.trim() || '';
    const password = document.getElementById('auth-password')?.value || '';
    const submitBtn = document.getElementById('password-login-submit-btn');

    if (!rawIdentifier) {
      setFieldError('err-identifier', 'Enter your User ID (without @), Email ID, or Mobile number.');
      return;
    }

    if (rawIdentifier.startsWith('@')) {
      setFieldError('err-identifier', 'Enter your User ID without @, or enter a full Email ID.');
      return;
    }

    const isEmail = rawIdentifier.includes('@');
    if (isEmail) {
      if (!isValidEmailFormat(rawIdentifier)) {
        setFieldError('err-identifier', 'Enter a valid Email ID.');
        return;
      }
    } else {
      const validPhone = normalizePhoneInput(rawIdentifier);
      const validUserId = isValidUserIdWithoutAt(rawIdentifier);
      if (!validPhone && !validUserId) {
        setFieldError(
          'err-identifier',
          'Enter a valid User ID (without @), Email ID, or 7–15 digit Mobile number.'
        );
        return;
      }
    }

    if (password.length < 6) {
      setFieldError('err-password', 'Password must be at least 6 characters.');
      return;
    }

    setButtonBusy(submitBtn, true, 'Signing in...');
    authFlowInProgress = true;
    try {
      let targetEmail = rawIdentifier.toLowerCase();

      if (!isEmail) {
        const res = await fetch('/api/auth/password-login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ identifier: rawIdentifier, password }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.authEmail) {
          throw new Error(data?.error || 'Incorrect User ID, Email ID, Mobile number, or password.');
        }
        targetEmail = String(data.authEmail).trim().toLowerCase();
      }

      const cred = await signInWithEmailAndPassword(auth, targetEmail, password);
      try {
        await ensureUserProfile(cred.user);
      } catch (profileErr) {
        console.warn('Profile sync note:', profileErr);
      }
      showAlert('Signed in! Opening NEXORA...', true);
      window.location.replace(getPostAuthDestination('/app.html'));
    } catch (err) {
      authFlowInProgress = false;
      const msg =
        err instanceof Error && err.message.includes('Incorrect User ID')
          ? err.message
          : formatFirebaseAuthError(err);
      showAlert(msg);
      setButtonBusy(submitBtn, false);
    }
  });
}

function initPasswordSignupFlow() {
  const form = document.getElementById('password-signup-form');
  if (!form) return;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    setFieldError('err-display', '');
    setFieldError('err-userid', '');
    setFieldError('err-email', '');
    setFieldError('err-phone', '');
    setFieldError('err-password', '');

    const displayName = document.getElementById('signup-display')?.value?.trim() || '';
    const rawUserId = document.getElementById('signup-userid')?.value?.trim() || '';
    const email = document.getElementById('auth-email')?.value?.trim().toLowerCase() || '';
    const rawPhone = document.getElementById('signup-phone')?.value?.trim() || '';
    const password = document.getElementById('auth-password')?.value || '';
    const submitBtn = document.getElementById('password-signup-submit-btn');

    if (displayName.length < 2) {
      setFieldError('err-display', 'Display name must be at least 2 characters.');
      return;
    }

    if (rawUserId.includes('@')) {
      setFieldError('err-userid', 'User ID must not contain @.');
      return;
    }
    if (!isValidUserIdWithoutAt(rawUserId)) {
      setFieldError('err-userid', 'User ID must be 2–40 characters (letters, numbers, ., _, -) without @.');
      return;
    }
    const userId = rawUserId.toLowerCase();

    if (email && !isValidEmailFormat(email)) {
      setFieldError('err-email', 'Enter a valid Email ID.');
      return;
    }

    if (rawPhone.includes('@')) {
      setFieldError('err-phone', 'Mobile number must not contain @.');
      return;
    }
    const phoneDigits = rawPhone ? normalizePhoneInput(rawPhone) : '';
    if (rawPhone && !phoneDigits) {
      setFieldError('err-phone', 'Enter a valid 7–15 digit Mobile number.');
      return;
    }

    if (!email && !phoneDigits) {
      setFieldError('err-email', 'Provide at least an Email ID or a Mobile number.');
      setFieldError('err-phone', 'Provide at least an Email ID or a Mobile number.');
      return;
    }

    if (password.length < 6) {
      setFieldError('err-password', 'Password must be at least 6 characters.');
      return;
    }

    setButtonBusy(submitBtn, true, 'Creating account...');
    authFlowInProgress = true;
    try {
      const checkRes = await fetch('/api/auth/check-signup-identifiers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: userId, phoneNumber: phoneDigits }),
      });
      const checkJson = await checkRes.json().catch(() => ({}));
      if (!checkRes.ok) {
        authFlowInProgress = false;
        if (checkJson?.field === 'username') {
          setFieldError('err-userid', checkJson.error || 'This User ID is already taken.');
        } else if (checkJson?.field === 'phone') {
          setFieldError('err-phone', checkJson.error || 'This mobile number is already registered.');
        } else {
          showAlert(checkJson?.error || 'Could not validate account details.');
        }
        setButtonBusy(submitBtn, false);
        return;
      }

      const authEmail = email || `u_${userId}@nexora.local`;
      const cred = await createUserWithEmailAndPassword(auth, authEmail, password);
      await updateProfile(cred.user, { displayName }).catch(() => {});

      try {
        const token = await cred.user.getIdToken();
        await fetch('/api/auth/register-identifier', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            username: userId,
            ...(phoneDigits ? { phoneNumber: phoneDigits } : {}),
            setupCompleted: true,
          }),
        });
      } catch (regErr) {
        console.warn('Identifier sync note:', regErr);
      }

      markLocalFirstLoginSetupDone(cred.user.uid);

      try {
        await ensureUserProfile(cred.user, {
          displayName,
          username: userId,
          phoneNumber: phoneDigits,
          fromSignup: true,
          onboardingCompleted: true,
        });
      } catch (profileErr) {
        console.warn('Profile sync note:', profileErr);
      }

      if (email) {
        await sendEmailVerification(cred.user).catch((verErr) => {
          console.warn('Verification email note:', verErr?.code || verErr?.message);
        });
      }

      showAlert('Account created! Opening NEXORA...', true);
      window.location.replace(getPostAuthDestination('/app.html'));
    } catch (err) {
      authFlowInProgress = false;
      showAlert(formatFirebaseAuthError(err));
      setButtonBusy(submitBtn, false);
    }
  });
}

function startCooldownTimer(btn, defaultSeconds = 60) {
  if (!btn) return;
  let remaining = defaultSeconds;
  btn.disabled = true;
  btn.textContent = `Resend (${remaining}s)`;
  const timer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(timer);
      btn.disabled = false;
      btn.textContent = 'Resend OTP';
    } else {
      btn.textContent = `Resend (${remaining}s)`;
    }
  }, 1000);
}

function initVerifyPage() {
  if (document.body.dataset.page !== 'verify') return;
  const emailTarget = document.getElementById('verify-email-address');
  const resendBtn = document.getElementById('resend-verify-btn');
  const checkBtn = document.getElementById('check-verify-btn');
  const logoutBtn = document.getElementById('verify-logout-btn');

  onAuthStateChanged(auth, async (user) => {
    if (!user) {
      window.location.replace('/login.html');
      return;
    }
    if (emailTarget) emailTarget.textContent = user.email || 'your email address';
    if (await resolveVerifiedSession(user)) {
      window.location.replace(getPostAuthDestination('/app.html'));
    }
  });

  resendBtn?.addEventListener('click', async () => {
    clearAlert();
    const user = auth.currentUser;
    if (!user) return;
    try {
      await checkRateLimit('verify', user.email || user.uid);
      await sendEmailVerification(user);
      startCooldownTimer(resendBtn, 60);
      showAlert('Verification link resent! Check your inbox or spam folder.', true);
    } catch (err) {
      showAlert(formatFirebaseAuthError(err));
    }
  });

  checkBtn?.addEventListener('click', async () => {
    clearAlert();
    const user = auth.currentUser;
    if (!user) return;
    setButtonBusy(checkBtn, true, 'Checking...');
    try {
      await user.reload();
      if (isUserVerified(user)) {
        showAlert('Email verified! Opening NEXORA...', true);
        window.location.replace(getPostAuthDestination('/app.html'));
      } else {
        showAlert('Email is not verified yet. Please click the verification link sent to your inbox.');
        setButtonBusy(checkBtn, false);
      }
    } catch (err) {
      showAlert(formatFirebaseAuthError(err));
      setButtonBusy(checkBtn, false);
    }
  });

  logoutBtn?.addEventListener('click', async () => {
    await signOut(auth);
    window.location.replace('/login.html');
  });
}

function initForgotPasswordPage() {
  const form = document.getElementById('forgot-form');
  if (!form) return;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    setFieldError('err-email', '');
    const email = document.getElementById('forgot-email')?.value?.trim() || '';
    const submitBtn = document.getElementById('forgot-submit-btn');

    if (!isValidEmailFormat(email)) {
      setFieldError('err-email', 'Enter a valid email address.');
      return;
    }

    setButtonBusy(submitBtn, true, 'Sending...');
    try {
      await checkRateLimit('reset', email);
      await sendPasswordResetEmail(auth, email);
      showAlert(`Password reset email sent to ${email}.`, true);
    } catch (err) {
      showAlert(formatFirebaseAuthError(err));
    } finally {
      setButtonBusy(submitBtn, false);
    }
  });
}

function initResetPasswordPage() {
  const form = document.getElementById('reset-form');
  if (!form) return;

  const params = new URLSearchParams(window.location.search);
  const oobCode = params.get('oobCode') || '';
  const emailBanner = document.getElementById('reset-email-banner');

  if (!oobCode) {
    showAlert('Missing reset code. Please request a fresh password reset link.');
  } else {
    verifyPasswordResetCode(auth, oobCode)
      .then((email) => {
        if (emailBanner) emailBanner.textContent = `Resetting password for ${email}`;
      })
      .catch((err) => showAlert(formatFirebaseAuthError(err)));
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert();
    setFieldError('err-password', '');
    const password = document.getElementById('reset-password')?.value || '';
    if (password.length < 6) {
      setFieldError('err-password', 'Password must be at least 6 characters.');
      return;
    }
    try {
      await confirmPasswordReset(auth, oobCode, password);
      showAlert('Password updated! Redirecting to sign in...', true);
      setTimeout(() => {
        window.location.replace('/login.html');
      }, 1000);
    } catch (err) {
      showAlert(formatFirebaseAuthError(err));
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  const page = document.body.dataset.page || '';
  if (['login', 'signup', 'forgot', 'reset'].includes(page)) {
    redirectIfAuthenticated({ defaultTarget: '/app.html', shouldRedirect: () => !authFlowInProgress });
  }

  try {
    const reason = new URLSearchParams(window.location.search).get('reason');
    if (reason === 'busy') {
      notifyUser('You cannot enter right now or the site is busy. Please try signing in again.', 'busy');
    }
  } catch {}

  initPasswordToggles();
  initGoogleAuthFlow();
  initPasswordLoginFlow();
  initPasswordSignupFlow();
  initVerifyPage();
  initForgotPasswordPage();
  initResetPasswordPage();
});
