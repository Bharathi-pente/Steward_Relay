/**
 * Shared OAuth constants.
 *
 * The cookie binds a provider redirect back to the browser that started it. It
 * lives here so the start route and the callback cannot drift apart.
 */
export const OAUTH_STATE_COOKIE = 'relay_oauth_state';

/** Cookie attributes for the binding. HttpOnly: scripts never read the state. */
export function oauthStateCookie(state: string, secure: boolean): string {
  return `${OAUTH_STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${
    secure ? '; Secure' : ''
  }`;
}
