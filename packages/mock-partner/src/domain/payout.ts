export const PAYOUT_STATUSES = ['pending', 'paid', 'failed', 'reversed'] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

export const NEW_PAYOUT_OUTCOMES = ['pending', 'paid', 'failed'] as const;
export type NewPayoutOutcome = (typeof NEW_PAYOUT_OUTCOMES)[number];

export const PARTNER_MODES = ['strong', 'weak'] as const;
export type PartnerMode = (typeof PARTNER_MODES)[number];

export const TIMEOUT_FAULTS = ['none', 'drop', 'hang'] as const;
export type TimeoutFault = (typeof TIMEOUT_FAULTS)[number];

export const REVERSAL_REASONS = ['bank_return', 'partner_recall', 'other'] as const;
export type ReversalReason = (typeof REVERSAL_REASONS)[number];

export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
export const DEFAULT_KEY_TTL_MS = 24 * 60 * 60 * 1000;

export interface PayoutMetadata {
  readonly claimId: string;
  readonly [key: string]: unknown;
}

export interface Payout {
  readonly id: string;
  readonly amount: string;
  readonly currency: string;
  readonly reference: string;
  readonly status: PayoutStatus;
  readonly metadata: PayoutMetadata;
  readonly createdAt: number;
  /** Set when the payout was bound to a quote: the partner honours that quote's INR amount. */
  readonly quoteId?: string | undefined;
  readonly targetAmount?: string | undefined;
  readonly targetCurrency?: string | undefined;
  /** Chain mode: when INR was paid, which is after `createdAt`. */
  readonly paidAt?: number | undefined;
  readonly reversedAt?: number | undefined;
  readonly reversalReason?: ReversalReason | undefined;
}

/** Whom to pay, and the salt of the claim's biller hash. Personal data: never log or store it. */
export interface Payee {
  readonly details: string;
  readonly saltHex: string;
}

export interface CreatePayoutRequest {
  readonly amount: string;
  readonly currency: string;
  readonly reference: string;
  readonly metadata: PayoutMetadata;
  readonly quoteId?: string | undefined;
  /** Chain mode only; `reference` is then the claim's address. */
  readonly payee?: Payee | undefined;
}

export interface SubmitPayoutIntent {
  readonly idempotencyKey: string;
  readonly amount: string;
  readonly currency: string;
  readonly reference: string;
  readonly quoteId?: string | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly payee?: Payee | undefined;
}

export interface SubmitPayoutResult {
  readonly reference: string;
  readonly payoutId: string;
  readonly status: PayoutStatus;
  /** What the partner committed to, when the payout was bound to a quote. */
  readonly quoteId?: string | undefined;
  readonly targetAmount?: string | undefined;
  readonly targetCurrency?: string | undefined;
}

/** Declares partner behaviour so workflows read capabilities instead of forking on vendor name. */
export interface PartnerCapabilities {
  readonly idempotencyKey: boolean;
  readonly keyTtlMs: number | null;
  readonly enquiryConsistency: 'strong' | 'eventual';
  readonly eventSource: 'webhooks' | 'polling';
  readonly recipientOnboarding: boolean;
  readonly steps: 1 | 2;
}

/** Deterministic JSON representation with sorted object keys for idempotency body comparison. */
export function canonicalJson(value: unknown): string {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return 'null';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }
  const entries = Object.entries(value)
    .filter(([, val]) => val !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const body = entries.map(([key, val]) => `${JSON.stringify(key)}:${canonicalJson(val)}`);
  return `{${body.join(',')}}`;
}
