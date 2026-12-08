const HEX_SHA512 = /^[0-9a-fA-F]{128}$/;
const encoder = new TextEncoder();

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
};

/**
 * Checks a Paystack webhook's x-paystack-signature: hex HMAC-SHA512 of the raw request body,
 * keyed with the secret key. Web Crypto's verify compares in constant time. Anything malformed,
 * and an empty key, is simply refused.
 */
export const verifyPaystackSignature = async (
  rawBody: Uint8Array,
  signature: string | null | undefined,
  secretKey: string,
): Promise<boolean> => {
  if (!secretKey || !signature || !HEX_SHA512.test(signature)) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secretKey),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify('HMAC', key, hexToBytes(signature), new Uint8Array(rawBody));
};
