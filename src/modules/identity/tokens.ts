const hex = (buffer: ArrayBuffer) =>
  Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** Hex SHA-256 of a high-entropy token (never of a password or another guessable value). */
export const hashToken = async (token: string): Promise<string> =>
  hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));

/**
 * Hex HMAC-SHA-256 of a low-entropy value (an email, an IP) under the auth secret, for keys that
 * must not be reversible by guessing, such as the sign-in counters.
 */
export const keyedHash = async (secret: string, value: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)));
};

/** 32 random bytes as base64url (43 characters, 256 bits): too many to guess, so SHA-256 is enough. */
export const newInviteToken = async (): Promise<{ token: string; tokenHash: string }> => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return { token, tokenHash: await hashToken(token) };
};
