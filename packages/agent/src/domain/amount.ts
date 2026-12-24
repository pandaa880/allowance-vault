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

/** ASCII digits with at most 6 decimals: USDC as a person types it. */
const USDC_PATTERN = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/;

/** USDC text to base units, from the digits alone: no number type touches the amount. */
export function parseUsdc(input: string): Result<bigint, AmountRejection> {
  const [, whole, fraction = ''] = USDC_PATTERN.exec(input) ?? [];
  if (whole === undefined) return err({ kind: 'InvalidAmount' });
  return parseAmount(`${whole}${fraction.padEnd(6, '0')}`.replace(/^0+/, ''));
}
