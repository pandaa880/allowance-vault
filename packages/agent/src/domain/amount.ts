import { err, ok, type Result } from '@allowance-vault/ledger';

/** The largest amount a Postgres `bigint` column holds. */
const MAX_AMOUNT = 9_223_372_036_854_775_807n;
/** ASCII digits, no sign, no leading zero, at most as long as `MAX_AMOUNT`. */
const AMOUNT_PATTERN = /^[1-9][0-9]{0,18}$/;

export type AmountRejection = { readonly kind: 'InvalidAmount' };

/** A digit string in USDC base units, more than zero. Never goes through `number`. */
export function parseAmount(input: string): Result<bigint, AmountRejection> {
  if (!AMOUNT_PATTERN.test(input)) return err({ kind: 'InvalidAmount' });
  const amount = BigInt(input);
  return amount <= MAX_AMOUNT ? ok(amount) : err({ kind: 'InvalidAmount' });
}
