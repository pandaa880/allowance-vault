// One claim's life, and what each of the three sides then holds about it.
import { randomBytes } from 'node:crypto';
import type { ScopedClaimFacts } from '@allowance-vault/ledger';
import { chainScope, ledgerClaimId } from '@allowance-vault/payout-workflow';
import { getAddressDecoder } from '@solana/kit';
import type { ChainClaim, ChainFacts } from '../../src/domain/chain.js';
import type { StatementEntry } from '../../src/domain/report.js';

export const LIVES = [
  'paid',
  'confirmed',
  'settled',
  'failed_refunded',
  'reversed',
  'declined_waiting',
  'declined',
  'ended',
  'wallet',
] as const;
export type Life = (typeof LIVES)[number];

export const WINDOW = { from: 0, to: 1_000_000 };
export const NOW = 10_000_000;

export const newAddress = (): string => getAddressDecoder().decode(randomBytes(32));

export interface Sides {
  /** `null` for a wallet claim, which the chain only counts. */
  readonly chain: ChainClaim | null;
  readonly ledger: ScopedClaimFacts | null;
  readonly lines: readonly StatementEntry[];
}

/** `at` is when the claim was requested; everything else follows within a few hundred ms. */
export function sidesOf(life: Life, amount = 1_234_567n, at = 1_000, allowance = newAddress()) {
  if (life === 'wallet') return { chain: null, ledger: null, lines: [] } satisfies Sides;
  const claimAddress = newAddress();
  const claimId = ledgerClaimId(claimAddress);
  const payoutId = `po_${claimAddress}`;
  const chain: ChainClaim = {
    claimAddress,
    claimId,
    allowance,
    amount,
    requestedAt: at,
    releasedAt: null,
    confirmedAt: null,
    payoutFailedAt: null,
    refundedAt: null,
    uncapturedAt: null,
  };
  const scope = chainScope(allowance, 0n);
  const ledger: ScopedClaimFacts = {
    record: { claimId, scope, currency: 'USDC', amount },
    status: { state: 'reserved' },
    payouts: [],
    refunds: [],
    openedAt: at + 100,
    statusAt: at + 300,
    reserve: 0n,
    reservedAt: at + 100,
    returnedAt: null,
  };
  const line: StatementEntry = {
    type: 'payout',
    payoutId,
    reference: claimAddress,
    amount,
    currency: 'USDC',
    at: at + 150,
  };
  const released = { ...chain, releasedAt: at + 200 };
  const booked = [{ payoutId, bookedAt: at + 300 }];
  const paid = {
    ...ledger,
    status: { state: 'paid', receiptVerified: true },
    payouts: booked,
  } as const;
  const failed = (reason: 'partner_failed' | 'fx_declined' | 'ended_on_chain') => ({
    ...ledger,
    status: { state: 'failed', reason } as const,
    returnedAt: at + 500,
    statusAt: at + 300,
  });
  const byLife: Readonly<Record<Exclude<Life, 'wallet'>, Sides>> = {
    paid: { chain: released, ledger: paid, lines: [line] },
    confirmed: { chain: { ...released, confirmedAt: at + 400 }, ledger: paid, lines: [line] },
    settled: {
      chain: released,
      ledger: { ...paid, status: { state: 'settled' }, statusAt: at + 600 },
      lines: [line],
    },
    failed_refunded: {
      chain: { ...released, payoutFailedAt: at + 300, refundedAt: at + 400 },
      ledger: failed('partner_failed'),
      lines: [],
    },
    reversed: {
      chain: { ...released, refundedAt: at + 500 },
      ledger: {
        ...paid,
        status: { state: 'reversed' },
        refunds: [{ payoutId, bookedAt: at + 600 }],
      },
      lines: [line, { ...line, type: 'reversal', at: at + 450, reason: 'bank_return' }],
    },
    declined_waiting: {
      chain,
      ledger: { ...failed('fx_declined'), reserve: amount, returnedAt: null },
      lines: [],
    },
    declined: {
      chain: { ...chain, uncapturedAt: at + 400 },
      ledger: failed('fx_declined'),
      lines: [],
    },
    ended: {
      chain: { ...chain, uncapturedAt: at + 400 },
      ledger: failed('ended_on_chain'),
      lines: [],
    },
  };
  return byLife[life];
}

/** The three sides of several claims, every allowance proven past the window. */
export function together(sides: readonly Sides[]) {
  const claims = sides.flatMap((side) => (side.chain ? [side.chain] : []));
  const facts: ChainFacts = {
    allowances: [...new Set(claims.map((claim) => claim.allowance))].map((address) => ({
      address,
      trusted: true,
      matchedAt: WINDOW.to + 1,
    })),
    claims,
    walletClaims: sides.length - claims.length,
  };
  return {
    facts,
    ledger: sides.flatMap((side) => (side.ledger ? [side.ledger] : [])),
    lines: sides.flatMap((side) => side.lines),
  };
}
