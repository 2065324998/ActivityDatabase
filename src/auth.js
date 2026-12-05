import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

// Password hashing: scrypt, per-user salt, parameters stored with the
// hash string so verification never needs a separate salt lookup.
// Format: "scrypt:<saltHex>:<hashHex>:<N>:<r>:<p>". No plaintext is
// ever stored, logged, or returned.
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}:${SCRYPT_N}:${SCRYPT_R}:${SCRYPT_P}`;
}

export function verifyPassword(password, stored) {
  try {
    const [, saltHex, hashHex, n, r, p] = String(stored).split(':');
    const hash = Buffer.from(hashHex, 'hex');
    const computed = scryptSync(password, Buffer.from(saltHex, 'hex'), KEY_LEN, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
    return hash.length === computed.length && timingSafeEqual(hash, computed);
  } catch {
    return false;
  }
}

export function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

export function sessionSecret() {
  return process.env.SESSION_SECRET || randomBytes(32).toString('hex');
}

export function signSession(secret, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function readSession(secret, cookieHeader) {
  if (!cookieHeader) return null;
  const match = /(?:^|;\s*)ad_session=([^;]+)/.exec(cookieHeader);
  if (!match) return null;
  const [body, sig] = decodeURIComponent(match[1]).split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.exp < Date.now() || typeof payload.userId !== 'number') return null;
    return payload;
  } catch {
    return null;
  }
}

export function sessionCookie(token) {
  return `ad_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=43200`;
}

export function expiredCookie() {
  return 'ad_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0';
}

export function hashEmailForLog(email) {
  // Only ever used where a non-identifying marker is needed; never log the email itself.
  return createHash('sha256').update(String(email).toLowerCase(), 'utf8').digest('hex').slice(0, 12);
}
