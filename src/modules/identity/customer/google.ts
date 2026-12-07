import { verifyGoogleIdToken } from 'better-auth/social-providers';

/** What we take from a Google ID token that has been verified. */
export type GoogleClaims = {
  sub: string;
  email: string;
  emailVerified: boolean;
  givenName: string | null;
  familyName: string | null;
};

/** Verifies an ID token and returns its claims, or null for any token Google doesn't vouch for. */
export type GoogleIdTokenVerifier = (idToken: string) => Promise<GoogleClaims | null>;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

/**
 * The production verifier: Better Auth's Google check (signature against Google's published keys,
 * issuer accounts.google.com, audience = our client ID, expiry and maximum age).
 */
export const googleIdTokenVerifier =
  (clientId: string): GoogleIdTokenVerifier =>
  async (idToken) => {
    const claims = await verifyGoogleIdToken({ token: idToken, audience: clientId });
    if (!claims) return null;
    const sub = text(claims.sub);
    const email = text(claims.email);
    if (!sub || !email) return null;
    return {
      sub,
      email,
      emailVerified: claims.email_verified === true,
      givenName: text(claims.given_name),
      familyName: text(claims.family_name),
    };
  };
