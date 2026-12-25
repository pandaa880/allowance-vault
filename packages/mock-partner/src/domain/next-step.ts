// The partner's next step, from two facts only: its payout and the finalized claim (ADR 0018).
import { ClaimState } from '@allowance-vault/client';
import type { PayoutStatus } from './payout.js';

/** `closed`: the claim account is gone, which the program only allows once nothing is owed. */
export type ObservedClaim = ClaimState | 'closed';

export type NextStep =
  | 'capture'
  | 'pay'
  | 'fail'
  | 'confirm'
  | 'fail_payout'
  | 'refund'
  | 'nothing';

const STEPS: Readonly<Record<PayoutStatus, ReadonlyMap<ObservedClaim, NextStep>>> = {
  pending: new Map<ObservedClaim, NextStep>([
    [ClaimState.Approved, 'capture'],
    [ClaimState.Released, 'pay'],
    [ClaimState.Rejected, 'fail'],
    [ClaimState.Cancelled, 'fail'],
    [ClaimState.Expired, 'fail'],
    // A captured claim cannot be closed before we confirm or refund it.
    ['closed', 'fail'],
  ]),
  paid: new Map<ObservedClaim, NextStep>([[ClaimState.Released, 'confirm']]),
  failed: new Map<ObservedClaim, NextStep>([
    [ClaimState.Released, 'fail_payout'],
    [ClaimState.PayoutFailed, 'refund'],
  ]),
  reversed: new Map<ObservedClaim, NextStep>([
    [ClaimState.Released, 'refund'],
    [ClaimState.PartnerConfirmed, 'refund'],
  ]),
};

export function nextStep(status: PayoutStatus, claim: ObservedClaim): NextStep {
  return STEPS[status].get(claim) ?? 'nothing';
}

/** Nothing more can happen on chain unless the payout's status changes. */
export function isSettled(status: PayoutStatus, claim: ObservedClaim): boolean {
  if (status === 'pending') return false;
  if (claim === 'closed' || claim === ClaimState.Refunded) return true;
  if (status === 'paid') return claim === ClaimState.PartnerConfirmed;
  return (
    status === 'failed' &&
    (claim === ClaimState.Rejected ||
      claim === ClaimState.Cancelled ||
      claim === ClaimState.Expired)
  );
}
