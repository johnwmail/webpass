/**
 * API helpers for E2E test setup and teardown.
 * Uses cookie-based auth and a simple cookie jar to persist cookies.
 */

const BASE_URL = process.env.TEST_BASE_URL || 'http://localhost:18080';

export interface TestUser {
  fingerprint: string;
  email?: string;
  password: string;
  publicKey: string;
  privateKey?: string;
  totpSecret?: string;
  registrationCode?: string;
}

export interface ApiError {
  error: string;
}

// Simple cookie jar to persist cookies between API calls (per-user basis)
const userCookies = new Map<string, Map<string, string>>();

/**
 * Get or create cookie jar for a specific user.
 */
function getUserCookieJar(fingerprint: string): Map<string, string> {
  if (!userCookies.has(fingerprint)) {
    userCookies.set(fingerprint, new Map<string, string>());
  }
  return userCookies.get(fingerprint)!;
}

/**
 * Get cookie header for requests.
 */
function getCookieHeader(fingerprint: string): string | undefined {
  const jar = getUserCookieJar(fingerprint);
  const cookies = Array.from(jar.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
  return cookies || undefined;
}

/**
 * Ensure the user's cookie jar has a CSRF token by making a GET request.
 */
export async function ensureCsrfCookie(user: TestUser): Promise<void> {
  // Make a simple GET request to get a CSRF cookie
  // Use the checkUserExists endpoint which returns 200 or 404 but still sets cookies
  try {
    const headers: Record<string, string> = {};
    const cookieHeader = getCookieHeader(user.fingerprint);
    if (cookieHeader) {
      headers['Cookie'] = cookieHeader;
    }
    const response = await fetch(`${BASE_URL}/api/${user.fingerprint}`, {
      method: 'GET',
      headers,
    });
    extractCookies(user.fingerprint, response.headers);
  } catch {
    // Ignore errors - we just need the CSRF cookie
  }
}

/**
 * Add CSRF token from cookie jar to headers if available.
 */
function addCsrfHeader(fingerprint: string, headers: Record<string, string>): void {
  const jar = getUserCookieJar(fingerprint);
  const csrfToken = jar.get('webpass_csrf');
  if (csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }
}

/**
 * Extract cookies from response and store in user's jar.
 */
function extractCookies(fingerprint: string, headers: Headers) {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const cookies = typeof getSetCookie === 'function'
    ? getSetCookie.call(headers)
    : (headers.get('set-cookie') ? [headers.get('set-cookie')!] : []);
  if (cookies.length > 0) {
    const jar = getUserCookieJar(fingerprint);
    for (const cookie of cookies) {
      const match = cookie.match(/^([^=;]+)=([^;]+)/);
      if (match) {
        jar.set(match[1], match[2]);
      }
    }
  }
}

/**
 * Clear cookie jar for a specific user.
 */
export function clearUserCookies(fingerprint: string): void {
  userCookies.delete(fingerprint);
}

/**
 * Login via API. The server sets the httpOnly webpass_auth cookie.
 */
export async function apiLogin(user: TestUser): Promise<void> {
  // Cookie mode requires the double-submit CSRF token even for login.
  await ensureCsrfCookie(user);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const cookieHeader = getCookieHeader(user.fingerprint);
  if (cookieHeader) {
    headers['Cookie'] = cookieHeader;
  }
  addCsrfHeader(user.fingerprint, headers);

  const response = await fetch(`${BASE_URL}/api/${user.fingerprint}/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ password: user.password }),
  });

  extractCookies(user.fingerprint, response.headers);

  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error(`Failed to login: ${response.status} ${JSON.stringify(error)}`);
  }

  await response.json();
}

/**
 * Delete user account via API.
 * Uses cookie-based authentication.
 */
export async function apiDeleteAccount(user: TestUser): Promise<void> {
  try {
    // First login to get cookie set
    await apiLogin(user);

    // Ensure we have a CSRF cookie
    await ensureCsrfCookie(user);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const cookieHeader = getCookieHeader(user.fingerprint);
    if (cookieHeader) {
      headers['Cookie'] = cookieHeader;
      addCsrfHeader(user.fingerprint, headers);
    }

    const response = await fetch(`${BASE_URL}/api/${user.fingerprint}/account`, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ current_password: user.password }),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: response.statusText }));
      throw new Error(`Failed to delete account: ${response.status} ${JSON.stringify(error)}`);
    }
    
    // Clear cookie jar after successful deletion
    clearUserCookies(user.fingerprint);
  } catch (e) {
    // Ignore errors - account might not exist
    // Still clear cookies to avoid stale auth
    clearUserCookies(user.fingerprint);
  }
}

