import { CURRENCIES, type ClaimRecord } from '@allowance-vault/ledger';
import { z } from 'zod';
import type { PayoutClaim } from '../domain/payout.js';

/** A claim that cannot be paid as given: a caller bug, never fixed by a retry. */
export class InvalidPayoutClaim extends Error {
  override readonly name = 'InvalidPayoutClaim';
}

/** Workflow input is untrusted JSON: parsed before it reaches the ledger or the partner. */
const payoutClaimSchema = z.strictObject({
  claimId: z.uuid(),
  scope: z.string().min(1),
  currency: z.enum(CURRENCIES),
  amount: z.string().regex(/^[1-9]\d*$/, 'amount must be a positive integer string'),
});

export function parsePayoutClaim(input: unknown): PayoutClaim {
  const parsed = payoutClaimSchema.safeParse(input);
  if (!parsed.success) throw new InvalidPayoutClaim(z.prettifyError(parsed.error));
  return parsed.data;
}

/** The ledger's form of the claim: parsed first, so `BigInt` only ever sees a valid amount. */
export function claimRecordOf(input: unknown): ClaimRecord {
  const claim = parsePayoutClaim(input);
  return { ...claim, amount: BigInt(claim.amount) };
}
