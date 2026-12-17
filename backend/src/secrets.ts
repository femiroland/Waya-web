// AES-256-GCM vault for integration credentials stored in the database. Ciphertext is bound to (integration, field) via AAD,
// so a stolen ciphertext cannot be replayed under another field. Master key comes ONLY from the environment (never the DB).
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { AppError } from './core.ts';

export interface VaultKey { id: string; key: Buffer }
export class Vault {
  private cur: VaultKey; private all = new Map<string, Buffer>();
  constructor(current: VaultKey, previous: VaultKey[] = []) { this.cur = current; for (const k of [current, ...previous]) this.all.set(k.id, k.key); }
  static keyFrom(b64: string): VaultKey {
    const key = Buffer.from(b64.trim(), 'base64');
    if (key.length !== 32) throw new Error('SECRETS_MASTER_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)');
    return { id: createHash('sha256').update(key).digest('hex').slice(0, 8), key };
  }
  static fromEnv(e: Record<string, string | undefined>, allowEphemeral: boolean): Vault {
    if (!e.SECRETS_MASTER_KEY) { if (!allowEphemeral) throw new Error('SECRETS_MASTER_KEY is required'); return new Vault({ id: 'ephemeral', key: randomBytes(32) }); }
    return new Vault(Vault.keyFrom(e.SECRETS_MASTER_KEY), (e.SECRETS_MASTER_KEY_PREVIOUS ?? '').split(',').map(s => s.trim()).filter(Boolean).map(Vault.keyFrom));
  }
  get keyId() { return this.cur.id; }
  encrypt(plain: string, aad: string): string {
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', this.cur.key, iv); c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ['v1', this.cur.id, iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
  }
  decrypt(blob: string, aad: string): string {
    const [v, kid, iv, tag, ct] = blob.split('.');
    const key = this.all.get(kid);
    if (v !== 'v1' || !key || !iv || !tag || !ct) throw new AppError('SECRET_UNREADABLE', 'stored secret cannot be decrypted with the configured master key(s)', 500);
    try {
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url')); d.setAAD(Buffer.from(aad)); d.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
    } catch { throw new AppError('SECRET_UNREADABLE', 'stored secret failed authentication', 500); }
  }
  needsRotation(blob: string) { return blob.split('.')[1] !== this.cur.id; }
}
