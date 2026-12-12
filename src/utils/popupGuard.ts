const ALLOWED_AUTH_HOSTS = new Set([
  'zappyfun.firebaseapp.com',
  'accounts.google.com',
  'apis.google.com',
  'github.com',
]);

let authPopupAllowedUntil = 0;
let guardInstalled = false;

/**
 * Temporarily permits a popup window exclusively for an explicit user-triggered
 * Google or GitHub Firebase Auth sign-in flow.
 */
export function allowAuthPopupWindow(durationMs = 8000): void {
  authPopupAllowedUntil = Math.max(
    authPopupAllowedUntil,
    Date.now() + durationMs
  );
}

function isAllowedAuthPopupUrl(rawUrl?: string | URL): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(String(rawUrl), window.location.href);
    const host = parsed.hostname.toLowerCase();
    return (
      ALLOWED_AUTH_HOSTS.has(host) ||
      host.endsWith('.firebaseapp.com') ||
      host.endsWith('.google.com')
    );
  } catch {
    return false;
  }
}

/**
 * Strictly blocks all unauthorized window.open popups in the app while
 * continuing to allow Google & GitHub sign-in popups.
 */
export function installStrictPopupGuard(): void {
  if (guardInstalled || typeof window === 'undefined') return;
  guardInstalled = true;

  const nativeOpen = window.open.bind(window);

  window.open = function guardedWindowOpen(
    url?: string | URL,
    target?: string,
    features?: string
  ): Window | null {
    const withinAuthWindow = Date.now() <= authPopupAllowedUntil;
    if (withinAuthWindow || isAllowedAuthPopupUrl(url)) {
      return nativeOpen(url, target, features);
    }
    return null;
  };
}
