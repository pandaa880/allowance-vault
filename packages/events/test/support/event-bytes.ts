// The data of an event self-call, built with the generated encoders: tag, discriminator, fields.
import * as vault from '@allowance-vault/client';
import type { Address } from '@solana/kit';

export const EVENT_TAG = new Uint8Array([228, 69, 165, 46, 81, 203, 154, 29]);

const joined = (body: ArrayLike<number>): Uint8Array =>
  new Uint8Array([...EVENT_TAG, ...Array.from(body)]);

/** What an event says about the state at the time. */
export interface SampleValues {
  readonly claim?: Address;
  readonly number?: bigint;
  readonly amount?: bigint;
  readonly state?: vault.ClaimState;
  readonly trackedFunds?: bigint;
  readonly rulesVersion?: bigint;
}

/** A sample of every event the program has, for one allowance. */
export function sampleEvents(allowance: Address, other: Address, values: SampleValues = {}) {
  const { number = 0n, amount = 3n, trackedFunds = 10n, rulesVersion = 2n } = values;
  const claim = { allowance, claim: values.claim ?? other, number };
  const at = { time: 1n };
  const queued = { appliesAt: 2n, ...at };
  const ruled = { rulesVersion, ...at };
  const limits = { cap: 5n, threshold: 4n, paused: false };
  const route = {
    allowance,
    route: other,
    number: 0,
    kind: vault.RouteKind.AdBankWire,
    destination: other,
    attester: other,
  };
  const config = { config: other, pausedUntil: 1n, cooldownEnd: 2n, ...at };
  return {
    AllowanceCreated: vault.getAllowanceCreatedEventEncoder().encode({
      allowance,
      sender: other,
      id: 1n,
      mint: other,
      spender: other,
      guardian: null,
      withdrawalWallet: other,
      cap: 5n,
      threshold: 4n,
      periodAnchor: 0n,
      periodLength: 100n,
      rentLamports: 9n,
      ...at,
    }),
    ChangeCancelled: vault
      .getChangeCancelledEventEncoder()
      .encode({ allowance, kind: vault.ChangeKind.Route, canceller: other, ...at }),
    ClaimApproved: vault.getClaimApprovedEventEncoder().encode({
      ...claim,
      route: other,
      amount,
      billerHash: new Uint8Array(32).fill(1),
      expiresAt: 9n,
      ...ruled,
    }),
    ClaimCancelled: vault
      .getClaimCancelledEventEncoder()
      .encode({ ...claim, amount, canceller: other, ...at }),
    ClaimClosed: vault.getClaimClosedEventEncoder().encode({
      ...claim,
      state: values.state ?? vault.ClaimState.Cancelled,
      lamports: 8n,
      ...at,
    }),
    ClaimExpired: vault.getClaimExpiredEventEncoder().encode({ ...claim, amount, ...at }),
    ClaimRefunded: vault
      .getClaimRefundedEventEncoder()
      .encode({ ...claim, amount, trackedFunds, ...at }),
    ClaimRejected: vault.getClaimRejectedEventEncoder().encode({ ...claim, amount, ...at }),
    ClaimReleased: vault
      .getClaimReleasedEventEncoder()
      .encode({ ...claim, route: other, destination: other, amount, trackedFunds, ...at }),
    ClaimRequested: vault.getClaimRequestedEventEncoder().encode({
      ...claim,
      route: other,
      requester: other,
      amount,
      billerHash: new Uint8Array(32).fill(1),
      periodIndex: 0n,
      expiresAt: 9n,
      ...ruled,
    }),
    ConfigCreated: vault
      .getConfigCreatedEventEncoder()
      .encode({ config: other, pauseAuthority: other, ...at }),
    Funded: vault
      .getFundedEventEncoder()
      .encode({ allowance, funder: other, amount: 10n, trackedFunds, ...at }),
    GuardianApplied: vault
      .getGuardianAppliedEventEncoder()
      .encode({ allowance, guardian: other, ...ruled }),
    GuardianLeft: vault
      .getGuardianLeftEventEncoder()
      .encode({ allowance, guardian: other, ...ruled }),
    GuardianQueued: vault
      .getGuardianQueuedEventEncoder()
      .encode({ allowance, guardian: null, ...queued }),
    GuardianResigning: vault
      .getGuardianResigningEventEncoder()
      .encode({ allowance, guardian: other, leaveAt: 5n, ...ruled }),
    LimitsApplied: vault
      .getLimitsAppliedEventEncoder()
      .encode({ allowance, ...limits, spender: null, ...ruled }),
    LimitsQueued: vault
      .getLimitsQueuedEventEncoder()
      .encode({ allowance, cap: 6n, threshold: null, resume: false, spender: null, ...queued }),
    PayoutConfirmed: vault
      .getPayoutConfirmedEventEncoder()
      .encode({ ...claim, receiptHash: new Uint8Array(32).fill(2), ...at }),
    PayoutFailed: vault.getPayoutFailedEventEncoder().encode({ ...claim, reason: 3, ...at }),
    ProgramPauseLifted: vault.getProgramPauseLiftedEventEncoder().encode(config),
    ProgramPauseSet: vault.getProgramPauseSetEventEncoder().encode(config),
    RentWithdrawn: vault
      .getRentWithdrawnEventEncoder()
      .encode({ allowance, amount: 1n, remaining: 2n, ...at }),
    ResignationCancelled: vault
      .getResignationCancelledEventEncoder()
      .encode({ allowance, guardian: other, ...ruled }),
    RouteAdded: vault.getRouteAddedEventEncoder().encode({ ...route, ...at }),
    RouteApplied: vault.getRouteAppliedEventEncoder().encode({ ...route, ...ruled }),
    RouteDisabled: vault
      .getRouteDisabledEventEncoder()
      .encode({ allowance, route: other, number: 0, dropped: vault.ChangeKind.Limits, ...ruled }),
    RouteQueued: vault.getRouteQueuedEventEncoder().encode({
      allowance,
      kind: vault.RouteKind.Wallet,
      destination: other,
      attester: null,
      ...queued,
    }),
    RulesTightened: vault
      .getRulesTightenedEventEncoder()
      .encode({ allowance, ...limits, spender: null, dropped: null, ...ruled }),
    TighteningUndone: vault
      .getTighteningUndoneEventEncoder()
      .encode({ allowance, ...limits, dropped: null, ...ruled }),
    WithdrawalWalletApplied: vault
      .getWithdrawalWalletAppliedEventEncoder()
      .encode({ allowance, withdrawalWallet: other, ...ruled }),
    WithdrawalWalletQueued: vault
      .getWithdrawalWalletQueuedEventEncoder()
      .encode({ allowance, withdrawalWallet: other, ...queued }),
    Withdrawn: vault.getWithdrawnEventEncoder().encode({
      allowance,
      destination: other,
      amount: 1n,
      trackedFunds,
      ...ruled,
    }),
  };
}

export type SampleName = keyof ReturnType<typeof sampleEvents>;

/** The instruction data of the self-call that emits `name`. */
export const eventData = (allowance: Address, other: Address, name: SampleName): Uint8Array =>
  joined(sampleEvents(allowance, other)[name]);

export const wrapEvent = joined;
