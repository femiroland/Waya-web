// Storage contracts. Two families implement them: in-memory (unit tests) and SQL (PostgreSQL in production).
import type { Account, AcctType, LedgerTx, PostInput } from '../core.ts';

export type Where = Record<string, any>; // { col: value | {in,gt,gte,lt,lte,ne,like} , $or: Where[] }
export interface FindOpts { order?: string; desc?: boolean; limit?: number; offset?: number }
export interface AggRow { count: number; sum: number; [k: string]: any }

export interface Coll<T = any> {
  get(id: string): Promise<T | undefined>;
  /** get + row lock (SELECT … FOR UPDATE on PostgreSQL). Use before read-modify-write of money-relevant rows. */
  lock(id: string): Promise<T | undefined>;
  /** Plain INSERT. A unique-constraint hit throws AppError('UNIQUE_VIOLATION'). */
  insert(o: T): Promise<void>;
  /** Upsert by id. Objects are DETACHED: mutating one never changes storage until put() is called. */
  put(o: T): Promise<void>;
  find(where?: Where, o?: FindOpts): Promise<T[]>;
  one(where: Where): Promise<T | undefined>;
  count(where?: Where): Promise<number>;
  agg(a: { groupBy?: string[]; sum?: string; where?: Where }): Promise<AggRow[]>;
  delete(id: string): Promise<boolean>;
}

export interface LedgerRepo {
  ensureAccount(id: string, type: AcctType, noOverdraft?: boolean, ownerId?: string): Promise<Account>;
  account(id: string): Promise<Account | undefined>;
  /** Post a balanced immutable ledger transaction; locks accounts in sorted order; refuses overdraft/duplicate ref. */
  post(p: PostInput, at: number): Promise<LedgerTx>;
  txByRef(ref: string): Promise<LedgerTx | undefined>;
  txsForAccounts(ids: string[], limit?: number): Promise<LedgerTx[]>;
  trialBalance(): Promise<{ debit: number; credit: number; balanced: boolean }>;
  replayBalance(accountId: string): Promise<number>;
  /** Accounts whose stored balance differs from the sum of their immutable entries. Must be empty. */
  integrity(): Promise<{ trial: { debit: number; credit: number; balanced: boolean }; mismatches: { id: string; stored: number; replayed: number }[] }>;
  sumBalances(prefix: string): Promise<number>;
}

export const COLLECTION_NAMES = ['users', 'sessions', 'refreshTokens', 'authTokens', 'deposits', 'webhookEvents', 'transfers', 'products', 'payments', 'providerTxs', 'beneficiaries', 'refunds', 'refundRequests', 'idem', 'referrals', 'rewards', 'notifications', 'outbox', 'admins', 'adminSessions', 'adjustments', 'audit', 'settings', 'loginFailures', 'integrations', 'kyc', 'risk'] as const;
export type CollName = typeof COLLECTION_NAMES[number];
export type Repo = { [K in CollName]: Coll } & { ledger: LedgerRepo; lockUser(userId: string): Promise<void> };

export interface Db {
  readonly kind: 'memory' | 'postgres' | 'sqlite';
  tx<T>(fn: (r: Repo) => Promise<T>): Promise<T>;
  health(): Promise<boolean>;
  /** Cross-instance mutual exclusion for background jobs. Returns false if another instance holds it. */
  tryJobLock(name: string, fn: () => Promise<void>): Promise<boolean>;
  close(): Promise<void>;
}
