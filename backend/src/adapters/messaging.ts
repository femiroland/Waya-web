// Email (Resend) and SMS (Termii) adapters + the dev-only console sink. Credentials come from admin-managed integrations.
import { AppError } from '../core.ts';
import type { Fetch } from '../gateway.ts';
import type { IntegrationService } from '../integrations.ts';

export interface Message { channel: 'email' | 'sms'; to: string; subject?: string; text: string }
export interface Sender { send(m: Message): Promise<void> }

export class ResendEmail implements Sender {
  private ints: IntegrationService; private f: Fetch;
  constructor(ints: IntegrationService, f: Fetch = fetch as unknown as Fetch) { this.ints = ints; this.f = f; }
  async send(m: Message) {
    const c = await this.ints.require('resend');
    const res = await this.f('https://api.resend.com/emails', { method: 'POST', headers: { authorization: `Bearer ${c.secrets.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ from: c.config.from, to: [m.to], subject: m.subject ?? 'Waya', text: m.text }), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new AppError('EMAIL_FAILED', `email provider HTTP ${res.status}`, 502);
  }
}
export class TermiiSms implements Sender {
  private ints: IntegrationService; private f: Fetch;
  constructor(ints: IntegrationService, f: Fetch = fetch as unknown as Fetch) { this.ints = ints; this.f = f; }
  async send(m: Message) {
    const c = await this.ints.require('termii'), base = (c.config.baseUrl || 'https://api.ng.termii.com').replace(/\/$/, '');
    const res = await this.f(`${base}/api/sms/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ api_key: c.secrets.apiKey, to: m.to.replace(/^0/, '234'), from: c.config.senderId, sms: m.text, type: 'plain', channel: 'generic' }), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new AppError('SMS_FAILED', `sms provider HTTP ${res.status}`, 502);
  }
}
/** Development/test sink: keeps messages in memory, never logs token-bearing bodies. */
export class MemorySender implements Sender { sent: Message[] = []; async send(m: Message) { this.sent.push(m); } }

export class Messenger {
  private ints: IntegrationService; private email: Sender; private sms: Sender; private dev: Sender | null;
  constructor(ints: IntegrationService, email: Sender, sms: Sender, dev: Sender | null) { this.ints = ints; this.email = email; this.sms = sms; this.dev = dev; }
  async send(m: Message) {
    const id = m.channel === 'email' ? 'resend' : 'termii';
    if ((await this.ints.resolve(id))?.enabled) return (m.channel === 'email' ? this.email : this.sms).send(m);
    if (this.dev) return this.dev.send(m);
    throw new AppError('MESSAGING_NOT_CONFIGURED', `${m.channel} provider is not configured`, 503);
  }
}
