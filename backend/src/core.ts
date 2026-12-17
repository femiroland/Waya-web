// Core primitives: errors, integer-kobo money, ledger math shared by every storage backend.
import { randomUUID } from 'node:crypto';

export class AppError extends Error {
  code: string; status: number;
  /** When true, the transaction COMMITS what was written before the throw (used ONLY for audit entries / failure counters). */
  commit = false;
  constructor(code: string, message: string, status = 400) { super(message); this.code = code; this.status = status; }
}

/** Money is ALWAYS a positive safe integer number of kobo. No floats anywhere. */
export function kobo(n: unknown, label = 'amount'): number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0)
    throw new AppError('INVALID_AMOUNT', `${label} must be a positive whole number of kobo`);
  return n;
}
export const naira = (n: number): number => n * 100;
export const id = (p: string): string => `${p}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

export type AcctType = 'asset' | 'liability' | 'expense' | 'equity' | 'revenue';
export interface Account { id: string; type: AcctType; balance: number; noOverdraft: boolean; ownerId?: string }
export interface Entry { account: string; side: 'D' | 'C'; amount: number }
export interface LedgerTx { id: string; ref: string; kind: string; entries: Entry[]; meta: Record<string, unknown>; at: number }
export interface PostInput { ref: string; kind: string; entries: Entry[]; meta?: Record<string, unknown> }

export const DEBIT_NORMAL: AcctType[] = ['asset', 'expense'];
export const normalSide = (t: AcctType): 'D' | 'C' => (DEBIT_NORMAL.includes(t) ? 'D' : 'C');

/** Pure validation + balance computation. Used by every ledger implementation so the rules live in ONE place. */
export function planPost(accts: Map<string, Account>, p: PostInput): Map<string, number> {
  if (p.entries.length < 2) throw new AppError('LEDGER_UNBALANCED', 'a ledger transaction needs at least two entries', 500);
  let d = 0, c = 0;
  for (const e of p.entries) { kobo(e.amount, 'ledger amount'); if (e.side === 'D') d += e.amount; else if (e.side === 'C') c += e.amount; else throw new AppError('LEDGER_UNBALANCED', 'bad side', 500); }
  if (d !== c) throw new AppError('LEDGER_UNBALANCED', `debits ${d} != credits ${c}`, 500);
  const next = new Map<string, number>();
  for (const e of p.entries) {
    const a = accts.get(e.account);
    if (!a) throw new AppError('UNKNOWN_ACCOUNT', `unknown ledger account ${e.account}`, 500);
    const cur = next.get(a.id) ?? a.balance;
    next.set(a.id, cur + (e.side === normalSide(a.type) ? e.amount : -e.amount));
  }
  for (const [aid, bal] of next) if (accts.get(aid)!.noOverdraft && bal < 0) throw new AppError('INSUFFICIENT_FUNDS', 'insufficient available balance', 422);
  return next;
}

export const acct = {
  avail: (u: string) => `wallet:available:${u}`, pend: (u: string) => `wallet:pending:${u}`, rewards: (u: string) => `rewards:${u}`,
  clearing: 'sys:paystack_clearing', providers: 'sys:provider_settlement', promo: 'sys:promo_budget', adjust: 'sys:adjustments', revenue: 'sys:revenue',
};
