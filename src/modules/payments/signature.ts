import crypto from 'crypto';

export type SigFailure = 'SIGNATURE_MISSING' | 'SIGNATURE_MALFORMED' | 'SIGNATURE_MISMATCH' | 'TIMESTAMP_OUT_OF_TOLERANCE';
export type SigResult = { ok: true; timestamp: number } | { ok: false; code: SigFailure; message: string };

/** `X-Signature: t=<unix seconds>,v1=<hex>`  (multiple v1= entries allowed, as with secret rotation). */
export function parseSignatureHeader(header: string): { t: number; v1: string[] } | null {
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't' && /^\d{1,12}$/.test(v)) t = Number(v);
    else if (k === 'v1' && /^[a-fA-F0-9]{64}$/.test(v)) v1.push(v.toLowerCase());
  }
  return t !== null && v1.length > 0 ? { t, v1 } : null;
}

/** hex(HMAC-SHA256(secret, "<t>.<raw body>")) computed over the exact received bytes. */
export function computeSignature(secret: string, t: number | string, rawBody: Buffer | string): string {
  return crypto.createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest('hex');
}

export function signPayload(secret: string, rawBody: Buffer | string, nowSec = Math.floor(Date.now() / 1000)): string {
  return `t=${nowSec},v1=${computeSignature(secret, nowSec, rawBody)}`;
}

export function verifySignature(
  rawBody: Buffer,
  header: string | undefined,
  secrets: string[],
  toleranceSeconds: number,
  nowSec = Math.floor(Date.now() / 1000),
): SigResult {
  if (!header) return { ok: false, code: 'SIGNATURE_MISSING', message: 'X-Signature header is required' };
  const parsed = parseSignatureHeader(header);
  if (!parsed) return { ok: false, code: 'SIGNATURE_MALFORMED', message: 'X-Signature must look like t=<unix>,v1=<hex>' };

  let match = false;
  for (const secret of secrets) {
    const expected = Buffer.from(computeSignature(secret, parsed.t, rawBody), 'hex');
    for (const candidate of parsed.v1) {
      const given = Buffer.from(candidate, 'hex');
      if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) match = true;
    }
  }
  if (!match) return { ok: false, code: 'SIGNATURE_MISMATCH', message: 'Signature verification failed' };

  // Checked AFTER the MAC so an attacker cannot probe the clock window without a valid signature.
  if (Math.abs(nowSec - parsed.t) > toleranceSeconds) {
    return { ok: false, code: 'TIMESTAMP_OUT_OF_TOLERANCE', message: `Timestamp outside the ${toleranceSeconds}s tolerance window (possible replay)` };
  }
  return { ok: true, timestamp: parsed.t };
}
