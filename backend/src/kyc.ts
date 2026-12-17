// KYC provider port. No adapter is implemented: verification is NEVER simulated. Until a licensed partner's adapter is added and
// enabled in the admin panel, submissions are refused with KYC_UNAVAILABLE.
import { AppError } from './core.ts';
export interface KycResult { status: 'VERIFIED' | 'FAILED' | 'PENDING'; providerRef?: string; nameMatch?: boolean }
export interface KycProvider { verify(r: { userId: string; kind: 'BVN' | 'NIN'; number: string; fullName: string }): Promise<KycResult> }
export class UnavailableKyc implements KycProvider { async verify(): Promise<KycResult> { throw new AppError('KYC_UNAVAILABLE', 'Identity verification is not available yet.', 503); } }
