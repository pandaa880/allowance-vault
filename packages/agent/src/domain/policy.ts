import { err, ok, type Result } from '@allowance-vault/ledger';
import { z } from 'zod';

const MIN_RATE_PAISE_PER_USDC = 1000n;
const MAX_RATE_PAISE_PER_USDC = 100_000n;

const rate = z
  .string()
  .regex(/^[1-9][0-9]{0,5}$/, { abort: true })
  .refine((digits) => {
    const paise = BigInt(digits);
    return paise >= MIN_RATE_PAISE_PER_USDC && paise <= MAX_RATE_PAISE_PER_USDC;
  }, 'rate out of bounds');

const limit = z.bigint().nonnegative();
const windowMs = z.int().positive();

const policy = z.strictObject({
  perPayoutLimit: limit,
  perRecipientPeriodLimit: limit,
  duplicateWindowMs: windowMs,
  rateTtlMs: windowMs,
  /** `WALLET` cannot be enabled before slice 3 builds it. */
  enabledRoutes: z.array(z.literal('PARTNER')),
  /** The parent's confirmed rate (paise per USDC) and when it was set; null until confirmed. */
  rate: z.strictObject({ paisePerUsdc: rate, setAt: z.int().nonnegative() }).nullable(),
});

export type Policy = z.infer<typeof policy>;
export type PolicyRejection = { readonly kind: 'InvalidPolicy' };

export function parsePolicy(input: unknown): Result<Policy, PolicyRejection> {
  const parsed = policy.safeParse(input);
  return parsed.success ? ok(parsed.data) : err({ kind: 'InvalidPolicy' });
}
