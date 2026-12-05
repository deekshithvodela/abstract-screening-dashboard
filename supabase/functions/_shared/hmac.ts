// Shared-secret authentication for the KRITI bridge (4 Dec 2026). No Supabase JWT: the two integration functions run
// with `verify_jwt = false` and check this signature before they parse a body or touch the database.
//
// Signature: hex HMAC-SHA256, keyed with the project secret KRITI_INGEST_SECRET, over `${timestamp}.${rawBody}`.
// Headers: x-kriti-timestamp (unix seconds) and x-kriti-signature (hex). A timestamp outside 300 seconds is refused,
// so a captured request cannot be replayed. Deno-free on purpose: the unit tests import it directly.
const TEXT_ENCODER = new TextEncoder();
const MAX_SKEW_SECONDS = 300;

export type HmacResult = { ok: true } | { ok: false; code: string };

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Same length and equal, without an early exit on the first differing character. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signHmac(
  secret: string,
  timestamp: string,
  rawBody: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    TEXT_ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(`${timestamp}.${rawBody}`));
  return toHex(signature);
}

export async function verifyHmac(
  rawBody: string,
  timestamp: string | null,
  signature: string | null,
  secret: string | null,
  nowMs: number = Date.now(),
): Promise<HmacResult> {
  if (!secret) return { ok: false, code: 'INGEST_NOT_CONFIGURED' };
  if (!timestamp || !signature) return { ok: false, code: 'MISSING_SIGNATURE' };
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds)) return { ok: false, code: 'BAD_SIGNATURE' };
  if (Math.abs(nowMs / 1000 - seconds) > MAX_SKEW_SECONDS) return { ok: false, code: 'STALE_SIGNATURE' };
  const expected = await signHmac(secret, timestamp, rawBody);
  if (!timingSafeEqual(expected, signature.toLowerCase())) return { ok: false, code: 'BAD_SIGNATURE' };
  return { ok: true };
}

export const HMAC_MAX_SKEW_SECONDS = MAX_SKEW_SECONDS;
