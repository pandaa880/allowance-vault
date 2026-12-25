import { CURRENCIES, MAX_AMOUNT, SCOPE_PATTERN, type ClaimRecord } from '@allowance-vault/ledger';
import { z } from 'zod';
import { isRateString } from '../domain/fx.js';
import type { PayoutClaim } from '../domain/payout.js';

/** A claim that cannot be paid as given: a caller bug, never fixed by a retry. */
export class InvalidPayoutClaim extends Error {
  override readonly name = 'InvalidPayoutClaim';
}

const POSITIVE_INTEGER = /^[1-9]\d*$/;

/**
 * Workflow input is untrusted JSON: parsed before it reaches the ledger or the partner, with the
 * ledger's own bounds. A claim the ledger would refuse must be refused here, at the starter:
 * otherwise its workflow starts and fails, and `REJECT_DUPLICATE` then blocks a corrected event.
 */
const payoutClaimSchema = z.strictObject({
  claimId: z.uuid(),
  scope: z.string().regex(SCOPE_PATTERN),
  currency: z.enum(CURRENCIES),
  amount: z
    .string()
    .refine(
      (amount) => POSITIVE_INTEGER.test(amount) && BigInt(amount) <= MAX_AMOUNT,
      `amount must be a positive integer string up to ${MAX_AMOUNT}`,
    ),
});

export function parsePayoutClaim(input: unknown): PayoutClaim {
  const parsed = payoutClaimSchema.safeParse(input);
  if (!parsed.success) throw new InvalidPayoutClaim(z.prettifyError(parsed.error));
  return parsed.data;
}

export function parsePeriodCap(input: unknown): bigint {
  if (typeof input !== 'string' || !POSITIVE_INTEGER.test(input)) {
    throw new InvalidPayoutClaim('period cap must be a positive integer string in base units');
  }
  return BigInt(input);
}

export function parseRate(input: unknown): string {
  if (!isRateString(input)) {
    throw new InvalidPayoutClaim(
      'confirmed rate must be a positive integer string (paise per USDC)',
    );
  }
  return input;
}

/** The ledger's form of the claim: parsed first, so `BigInt` only ever sees a valid amount. */
export function claimRecordOf(input: unknown): ClaimRecord {
  const claim = parsePayoutClaim(input);
  return { ...claim, amount: BigInt(claim.amount) };
}
