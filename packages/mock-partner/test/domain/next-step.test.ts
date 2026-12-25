import { ClaimState } from '@allowance-vault/client';
import { describe, expect, it } from 'vitest';
import {
  isSettled,
  nextStep,
  type NextStep,
  type ObservedClaim,
} from '../../src/domain/next-step.js';
import { PAYOUT_STATUSES, type PayoutStatus } from '../../src/index.js';

const claims: ReadonlyArray<ObservedClaim> = [
  ...Object.values(ClaimState).filter((value) => typeof value !== 'string'),
  'closed',
];

/** The ADR's table; every pair not listed is `nothing`. */
const TABLE: ReadonlyArray<readonly [PayoutStatus, ObservedClaim, NextStep]> = [
  ['pending', ClaimState.Approved, 'capture'],
  ['pending', ClaimState.Released, 'pay'],
  ['pending', ClaimState.Rejected, 'fail'],
  ['pending', ClaimState.Cancelled, 'fail'],
  ['pending', ClaimState.Expired, 'fail'],
  ['pending', 'closed', 'fail'],
  ['paid', ClaimState.Released, 'confirm'],
  ['failed', ClaimState.Released, 'fail_payout'],
  ['failed', ClaimState.PayoutFailed, 'refund'],
  ['reversed', ClaimState.Released, 'refund'],
  ['reversed', ClaimState.PartnerConfirmed, 'refund'],
];

describe('nextStep', () => {
  const pairs = PAYOUT_STATUSES.flatMap((status) =>
    claims.map((claim) => [status, claim] as const),
  );

  it.each(pairs)('%s x %s', (status, claim) => {
    const listed = TABLE.find(([s, c]) => s === status && c === claim);

    expect(nextStep(status, claim)).toBe(listed?.[2] ?? 'nothing');
  });

  it('never calls a pair with a step settled', () => {
    for (const [status, claim] of TABLE) expect(isSettled(status, claim)).toBe(false);
  });

  it.each([
    ['paid', ClaimState.PartnerConfirmed],
    ['failed', ClaimState.Refunded],
    ['reversed', ClaimState.Refunded],
    ['failed', ClaimState.Cancelled],
    ['paid', 'closed'],
  ] as const)('%s x %s is settled', (status, claim) => {
    expect(isSettled(status, claim)).toBe(true);
  });
});
