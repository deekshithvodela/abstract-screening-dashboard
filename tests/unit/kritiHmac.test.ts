import { describe, expect, it } from 'vitest';
import { HMAC_MAX_SKEW_SECONDS, signHmac, verifyHmac } from '../../supabase/functions/_shared/hmac';

// The same vector is pinned in the KRITI site's contract test, so a change on either side fails both suites.
const SECRET = 'test-secret';
const TS = '1700000000';
const BODY = '{"a":1}';
const SIGNATURE = '8cb2c3355fca388e9ac2caec004f4d5d7045d74937ab5faad61dc11682247a9f';
const NOW = 1700000000 * 1000;

describe('kriti bridge HMAC', () => {
  it('signs the pinned vector', async () => {
    expect(await signHmac(SECRET, TS, BODY)).toBe(SIGNATURE);
  });

  it('accepts a fresh, correct signature', async () => {
    expect(await verifyHmac(BODY, TS, SIGNATURE, SECRET, NOW)).toEqual({ ok: true });
  });

  it('accepts the signature in upper case', async () => {
    expect(await verifyHmac(BODY, TS, SIGNATURE.toUpperCase(), SECRET, NOW)).toEqual({ ok: true });
  });

  it('refuses a tampered body', async () => {
    expect(await verifyHmac('{"a":2}', TS, SIGNATURE, SECRET, NOW)).toEqual({ ok: false, code: 'BAD_SIGNATURE' });
  });

  it('refuses a stale timestamp', async () => {
    const late = NOW + (HMAC_MAX_SKEW_SECONDS + 1) * 1000;
    expect(await verifyHmac(BODY, TS, SIGNATURE, SECRET, late)).toEqual({ ok: false, code: 'STALE_SIGNATURE' });
  });

  it('refuses missing headers and a missing secret', async () => {
    expect(await verifyHmac(BODY, null, SIGNATURE, SECRET, NOW)).toEqual({ ok: false, code: 'MISSING_SIGNATURE' });
    expect(await verifyHmac(BODY, TS, null, SECRET, NOW)).toEqual({ ok: false, code: 'MISSING_SIGNATURE' });
    expect(await verifyHmac(BODY, TS, SIGNATURE, '', NOW)).toEqual({ ok: false, code: 'INGEST_NOT_CONFIGURED' });
  });
});
