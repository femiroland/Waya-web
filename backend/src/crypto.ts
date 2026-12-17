import { scryptSync, randomBytes, timingSafeEqual, createHmac, createHash } from 'node:crypto';
import { AppError } from './core.ts';

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(pw, salt, 64).toString('hex')}`;
}
export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const got = scryptSync(pw, Buffer.from(salt, 'hex'), 64), want = Buffer.from(hash, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8'), y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
export function signJwt(payload: Record<string, unknown>, secret: string, ttlSec: number, nowMs: number): string {
  const body = { ...payload, iat: Math.floor(nowMs / 1000), exp: Math.floor(nowMs / 1000) + ttlSec };
  const data = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(body)}`;
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
}
export function verifyJwt(token: string, secret: string, nowMs: number): Record<string, any> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new AppError('UNAUTHENTICATED', 'invalid token', 401);
  const sig = createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest('base64url');
  if (!safeEqualHex(sig, parts[2])) throw new AppError('UNAUTHENTICATED', 'invalid token', 401);
  const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  if (typeof p.exp !== 'number' || p.exp * 1000 < nowMs) throw new AppError('UNAUTHENTICATED', 'token expired', 401);
  return p;
}
export const hmacSha512 = (secret: string, raw: string) => createHmac('sha512', secret).update(raw).digest('hex');

// ---- TOTP (RFC 6238, SHA-1, 6 digits, 30s) for admin two-factor authentication ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf: Buffer): string { let bits = 0, val = 0, out = ''; for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } } if (bits) out += B32[(val << (5 - bits)) & 31]; return out; }
export function base32Decode(s: string): Buffer { let bits = 0, val = 0; const out: number[] = []; for (const ch of s.replace(/=+$/, '').toUpperCase()) { const i = B32.indexOf(ch); if (i < 0) continue; val = (val << 5) | i; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); }
export function totpAt(secretB32: string, timeMs: number): string {
  const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(timeMs / 30000)));
  const h = createHmac('sha1', base32Decode(secretB32)).update(ctr).digest(), o = h[h.length - 1] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, '0');
}
export function totpVerify(secretB32: string, code: string, nowMs: number): boolean {
  const c = String(code ?? '').replace(/\s/g, ''); if (!/^\d{6}$/.test(c)) return false;
  return [-1, 0, 1].some(w => safeEqualHex(totpAt(secretB32, nowMs + w * 30000), c));
}
export const newTotpSecret = () => base32Encode(randomBytes(20));
