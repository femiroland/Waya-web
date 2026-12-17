import { test } from 'node:test'; import assert from 'node:assert/strict';
import { Vault } from '../src/secrets.ts';
import { IntegrationService } from '../src/integrations.ts';
import { ADMIN_PW, mkAdmin, rejects, setup } from './helpers.ts';
import { randomBytes } from 'node:crypto';

const K = (n: number) => ({ id: `k${n}`, key: Buffer.alloc(32, n) });
test('vault: round-trips, binds ciphertext to its field, detects tampering and wrong keys', () => {
  const v = new Vault(K(1)), blob = v.encrypt('sk_live_supersecret', 'paystack:secretKey');
  assert.equal(v.decrypt(blob, 'paystack:secretKey'), 'sk_live_supersecret'); assert.ok(!blob.includes('supersecret'));
  assert.throws(() => v.decrypt(blob, 'paystack:publicKey'), /authentication|decrypt/);                           // moved to another field
  const parts = blob.split('.'); parts[4] = Buffer.from('tampered').toString('base64url'); assert.throws(() => v.decrypt(parts.join('.'), 'paystack:secretKey'));
  assert.throws(() => new Vault(K(2)).decrypt(blob, 'paystack:secretKey'), /cannot be decrypted/); assert.notEqual(v.encrypt('x'.repeat(10), 'a:b'), v.encrypt('x'.repeat(10), 'a:b'));   // random IV
  assert.throws(() => Vault.keyFrom('short'), /32 bytes/); assert.ok(Vault.keyFrom(randomBytes(32).toString('base64')).id);
});
test('admin-managed keys: write-only, masked in listings, never in audit, mode-checked, step-up + permission protected', async () => {
  const c = await setup(), root = await mkAdmin(c), fin = await mkAdmin(c, 'fin@waya.test', 'FINANCE'), SECRET = 'sk_test_THIS_MUST_NEVER_LEAK_9876';
  await rejects(c.a.updateIntegration(fin, 'paystack', { secrets: { secretKey: SECRET }, confirmPassword: ADMIN_PW }), 'FORBIDDEN'); await rejects(c.a.updateIntegration(root, 'paystack', { secrets: { secretKey: SECRET }, confirmPassword: 'wrong' }), 'STEPUP_REQUIRED');
  await rejects(c.a.updateIntegration(root, 'paystack', { enabled: true, confirmPassword: ADMIN_PW }), 'INTEGRATION_INCOMPLETE');                // no key yet
  await rejects(c.a.updateIntegration(root, 'paystack', { mode: 'live', secrets: { secretKey: SECRET }, confirmPassword: ADMIN_PW }), 'KEY_MODE_MISMATCH');
  await rejects(c.a.updateIntegration(root, 'paystack', { secrets: { publicKey: 'x' }, confirmPassword: ADMIN_PW }), 'UNKNOWN_FIELD'); await rejects(c.a.updateIntegration(root, 'paystack', { mode: 'prod', confirmPassword: ADMIN_PW }), 'INVALID_MODE');
  await rejects(c.a.updateIntegration(root, 'paybeta', { enabled: true, secrets: { apiKey: 'abcdefgh12345' }, confirmPassword: ADMIN_PW }), 'ADAPTER_NOT_AVAILABLE');                  // no adapter yet
  const r = await c.a.updateIntegration(root, 'paystack', { enabled: true, mode: 'test', secrets: { secretKey: SECRET }, config: { callbackUrl: 'https://usewaya.com/' }, confirmPassword: ADMIN_PW }); assert.deepEqual(r.secretsChanged, ['secretKey']);
  const list = JSON.stringify(await c.a.listIntegrations(root)); assert.ok(!list.includes('THIS_MUST_NEVER_LEAK')); const ps = (await c.a.listIntegrations(root)).find(i => i.id === 'paystack')!;
  assert.equal(ps.enabled, true); assert.deepEqual(ps.fields.find(f => f.key === 'secretKey'), { key: 'secretKey', label: 'Secret key', secret: true, required: true, hint: 'sk_test_… for test mode, sk_live_… for live mode', set: true, last4: '9876' });
  const stored = JSON.stringify(await c.read(r => r.integrations.find())); assert.ok(!stored.includes('THIS_MUST_NEVER_LEAK'));                          // encrypted at rest
  const audit = JSON.stringify(await c.read(r => r.audit.find())); assert.ok(!audit.includes('THIS_MUST_NEVER_LEAK')); assert.ok(audit.includes('integration.update'));
  assert.equal((await c.ints.resolve('paystack'))!.secrets.secretKey, SECRET);                                                                        // adapters can read it
  await rejects(c.a.updateIntegration(root, 'paystack', { mode: 'live', confirmPassword: ADMIN_PW }), 'KEY_MODE_MISMATCH');                           // can't flip to live with a test key
  await c.a.updateIntegration(root, 'paystack', { mode: 'live', secrets: { secretKey: 'sk_live_rotated_key_0001' }, confirmPassword: ADMIN_PW }); assert.equal((await c.ints.resolve('paystack'))!.secrets.secretKey, 'sk_live_rotated_key_0001');
  await c.a.updateIntegration(root, 'paystack', { enabled: false, secrets: { secretKey: null }, confirmPassword: ADMIN_PW }); assert.equal((await c.ints.resolve('paystack'))!.secrets.secretKey, undefined);
});
test('master-key rotation: old key still decrypts during rotation; re-encrypt moves everything to the new key', async () => {
  const c = await setup(), root = await mkAdmin(c); await c.a.updateIntegration(root, 'vtpass', { mode: 'sandbox', secrets: { apiKey: 'api-key-12345', publicKey: 'PK_abcdef12', secretKey: 'SK_abcdef12' }, confirmPassword: ADMIN_PW });
  const rotated = new IntegrationService(c.db, new Vault(K(9), [c.vault.keyId === 'test' ? { id: 'test', key: Buffer.alloc(32, 7) } : K(1)]), () => 0, 0);
  assert.equal((await rotated.resolve('vtpass'))!.secrets.apiKey, 'api-key-12345'); assert.equal(await rotated.reencryptAll(), 3);
  assert.equal(await rotated.reencryptAll(), 0); const only = new IntegrationService(c.db, new Vault(K(9)), () => 0, 0); assert.equal((await only.resolve('vtpass'))!.secrets.secretKey, 'SK_abcdef12');
  await rejects(c.ints.resolve('vtpass'), 'SECRET_UNREADABLE');                               // the old-key-only service can no longer read it
});
test('require(): clear 503 for missing/disabled integrations', async () => {
  const c = await setup(); await rejects(c.ints.require('vtpass'), 'INTEGRATION_NOT_CONFIGURED'); const root = await mkAdmin(c);
  await c.a.updateIntegration(root, 'vtpass', { secrets: { apiKey: 'api-key-12345', publicKey: 'PK_abcdef12', secretKey: 'SK_abcdef12' }, confirmPassword: ADMIN_PW }); await rejects(c.ints.require('vtpass'), 'INTEGRATION_NOT_CONFIGURED');   // saved but not enabled
  await c.a.updateIntegration(root, 'vtpass', { enabled: true, confirmPassword: ADMIN_PW }); assert.equal((await c.ints.require('vtpass')).mode, 'sandbox');
});
