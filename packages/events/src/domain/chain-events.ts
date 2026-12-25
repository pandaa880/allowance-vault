// The events of one finalized transaction (ADR 0018, part A, point 5). Pure.
import {
  ALLOWANCE_CREATED_EVENT_DISCRIMINATOR,
  CHANGE_CANCELLED_EVENT_DISCRIMINATOR,
  CLAIM_APPROVED_EVENT_DISCRIMINATOR,
  CLAIM_CANCELLED_EVENT_DISCRIMINATOR,
  CLAIM_CLOSED_EVENT_DISCRIMINATOR,
  CLAIM_EXPIRED_EVENT_DISCRIMINATOR,
  CLAIM_REFUNDED_EVENT_DISCRIMINATOR,
  CLAIM_REJECTED_EVENT_DISCRIMINATOR,
  CLAIM_RELEASED_EVENT_DISCRIMINATOR,
  CLAIM_REQUESTED_EVENT_DISCRIMINATOR,
  CONFIG_CREATED_EVENT_DISCRIMINATOR,
  FUNDED_EVENT_DISCRIMINATOR,
  GUARDIAN_APPLIED_EVENT_DISCRIMINATOR,
  GUARDIAN_LEFT_EVENT_DISCRIMINATOR,
  GUARDIAN_QUEUED_EVENT_DISCRIMINATOR,
  GUARDIAN_RESIGNING_EVENT_DISCRIMINATOR,
  LIMITS_APPLIED_EVENT_DISCRIMINATOR,
  LIMITS_QUEUED_EVENT_DISCRIMINATOR,
  PAYOUT_CONFIRMED_EVENT_DISCRIMINATOR,
  PAYOUT_FAILED_EVENT_DISCRIMINATOR,
  PROGRAM_PAUSE_LIFTED_EVENT_DISCRIMINATOR,
  PROGRAM_PAUSE_SET_EVENT_DISCRIMINATOR,
  RENT_WITHDRAWN_EVENT_DISCRIMINATOR,
  RESIGNATION_CANCELLED_EVENT_DISCRIMINATOR,
  ROUTE_ADDED_EVENT_DISCRIMINATOR,
  ROUTE_APPLIED_EVENT_DISCRIMINATOR,
  ROUTE_DISABLED_EVENT_DISCRIMINATOR,
  ROUTE_QUEUED_EVENT_DISCRIMINATOR,
  RULES_TIGHTENED_EVENT_DISCRIMINATOR,
  TIGHTENING_UNDONE_EVENT_DISCRIMINATOR,
  WITHDRAWAL_WALLET_APPLIED_EVENT_DISCRIMINATOR,
  WITHDRAWAL_WALLET_QUEUED_EVENT_DISCRIMINATOR,
  WITHDRAWN_EVENT_DISCRIMINATOR,
  getAllowanceCreatedEventDecoder,
  getChangeCancelledEventDecoder,
  getClaimApprovedEventDecoder,
  getClaimCancelledEventDecoder,
  getClaimClosedEventDecoder,
  getClaimExpiredEventDecoder,
  getClaimRefundedEventDecoder,
  getClaimRejectedEventDecoder,
  getClaimReleasedEventDecoder,
  getClaimRequestedEventDecoder,
  getConfigCreatedEventDecoder,
  getFundedEventDecoder,
  getGuardianAppliedEventDecoder,
  getGuardianLeftEventDecoder,
  getGuardianQueuedEventDecoder,
  getGuardianResigningEventDecoder,
  getLimitsAppliedEventDecoder,
  getLimitsQueuedEventDecoder,
  getPayoutConfirmedEventDecoder,
  getPayoutFailedEventDecoder,
  getProgramPauseLiftedEventDecoder,
  getProgramPauseSetEventDecoder,
  getRentWithdrawnEventDecoder,
  getResignationCancelledEventDecoder,
  getRouteAddedEventDecoder,
  getRouteAppliedEventDecoder,
  getRouteDisabledEventDecoder,
  getRouteQueuedEventDecoder,
  getRulesTightenedEventDecoder,
  getTighteningUndoneEventDecoder,
  getWithdrawalWalletAppliedEventDecoder,
  getWithdrawalWalletQueuedEventDecoder,
  getWithdrawnEventDecoder,
} from '@allowance-vault/client';
import {
  containsBytes,
  type Address,
  type Decoder,
  type ReadonlyUint8Array,
  type Signature,
} from '@solana/kit';
import { EventDecodeError } from './errors.js';

/** Anchor's tag in front of the data of an event's self-call. */
export const EVENT_IX_TAG: ReadonlyUint8Array = new Uint8Array([
  228, 69, 165, 46, 81, 203, 154, 29,
]);
const DISCRIMINATOR_BYTES = 8;

export interface Instruction {
  readonly programId: Address;
  readonly data: Uint8Array;
}

export interface ChainTransaction {
  readonly signature: Signature;
  readonly slot: bigint;
  readonly failed: boolean;
  /** Calls made by the program of outer instruction `outerIndex`. Outer ones are never events. */
  readonly inner: ReadonlyArray<{
    readonly outerIndex: number;
    readonly instructions: ReadonlyArray<Instruction>;
  }>;
}

function define<const Name extends string, Data>(
  name: Name,
  discriminator: ReadonlyUint8Array,
  decoder: Decoder<Data>,
) {
  return {
    name,
    discriminator,
    decode(bytes: Uint8Array): { readonly name: Name; readonly data: Data } {
      let read: [Data, number];
      try {
        read = decoder.read(bytes, EVENT_IX_TAG.length);
      } catch (error) {
        throw new EventDecodeError('undecodable', { cause: error });
      }
      const [data, end] = read;
      if (end !== bytes.length) throw new EventDecodeError('trailing_bytes');
      return { name, data };
    },
  };
}

/** Every event of the program; a test ties this to the committed IDL. */
export const EVENT_DECODERS = [
  define(
    'AllowanceCreated',
    ALLOWANCE_CREATED_EVENT_DISCRIMINATOR,
    getAllowanceCreatedEventDecoder(),
  ),
  define('ChangeCancelled', CHANGE_CANCELLED_EVENT_DISCRIMINATOR, getChangeCancelledEventDecoder()),
  define('ClaimApproved', CLAIM_APPROVED_EVENT_DISCRIMINATOR, getClaimApprovedEventDecoder()),
  define('ClaimCancelled', CLAIM_CANCELLED_EVENT_DISCRIMINATOR, getClaimCancelledEventDecoder()),
  define('ClaimClosed', CLAIM_CLOSED_EVENT_DISCRIMINATOR, getClaimClosedEventDecoder()),
  define('ClaimExpired', CLAIM_EXPIRED_EVENT_DISCRIMINATOR, getClaimExpiredEventDecoder()),
  define('ClaimRefunded', CLAIM_REFUNDED_EVENT_DISCRIMINATOR, getClaimRefundedEventDecoder()),
  define('ClaimRejected', CLAIM_REJECTED_EVENT_DISCRIMINATOR, getClaimRejectedEventDecoder()),
  define('ClaimReleased', CLAIM_RELEASED_EVENT_DISCRIMINATOR, getClaimReleasedEventDecoder()),
  define('ClaimRequested', CLAIM_REQUESTED_EVENT_DISCRIMINATOR, getClaimRequestedEventDecoder()),
  define('ConfigCreated', CONFIG_CREATED_EVENT_DISCRIMINATOR, getConfigCreatedEventDecoder()),
  define('Funded', FUNDED_EVENT_DISCRIMINATOR, getFundedEventDecoder()),
  define('GuardianApplied', GUARDIAN_APPLIED_EVENT_DISCRIMINATOR, getGuardianAppliedEventDecoder()),
  define('GuardianLeft', GUARDIAN_LEFT_EVENT_DISCRIMINATOR, getGuardianLeftEventDecoder()),
  define('GuardianQueued', GUARDIAN_QUEUED_EVENT_DISCRIMINATOR, getGuardianQueuedEventDecoder()),
  define(
    'GuardianResigning',
    GUARDIAN_RESIGNING_EVENT_DISCRIMINATOR,
    getGuardianResigningEventDecoder(),
  ),
  define('LimitsApplied', LIMITS_APPLIED_EVENT_DISCRIMINATOR, getLimitsAppliedEventDecoder()),
  define('LimitsQueued', LIMITS_QUEUED_EVENT_DISCRIMINATOR, getLimitsQueuedEventDecoder()),
  define('PayoutConfirmed', PAYOUT_CONFIRMED_EVENT_DISCRIMINATOR, getPayoutConfirmedEventDecoder()),
  define('PayoutFailed', PAYOUT_FAILED_EVENT_DISCRIMINATOR, getPayoutFailedEventDecoder()),
  define(
    'ProgramPauseLifted',
    PROGRAM_PAUSE_LIFTED_EVENT_DISCRIMINATOR,
    getProgramPauseLiftedEventDecoder(),
  ),
  define(
    'ProgramPauseSet',
    PROGRAM_PAUSE_SET_EVENT_DISCRIMINATOR,
    getProgramPauseSetEventDecoder(),
  ),
  define('RentWithdrawn', RENT_WITHDRAWN_EVENT_DISCRIMINATOR, getRentWithdrawnEventDecoder()),
  define(
    'ResignationCancelled',
    RESIGNATION_CANCELLED_EVENT_DISCRIMINATOR,
    getResignationCancelledEventDecoder(),
  ),
  define('RouteAdded', ROUTE_ADDED_EVENT_DISCRIMINATOR, getRouteAddedEventDecoder()),
  define('RouteApplied', ROUTE_APPLIED_EVENT_DISCRIMINATOR, getRouteAppliedEventDecoder()),
  define('RouteDisabled', ROUTE_DISABLED_EVENT_DISCRIMINATOR, getRouteDisabledEventDecoder()),
  define('RouteQueued', ROUTE_QUEUED_EVENT_DISCRIMINATOR, getRouteQueuedEventDecoder()),
  define('RulesTightened', RULES_TIGHTENED_EVENT_DISCRIMINATOR, getRulesTightenedEventDecoder()),
  define(
    'TighteningUndone',
    TIGHTENING_UNDONE_EVENT_DISCRIMINATOR,
    getTighteningUndoneEventDecoder(),
  ),
  define(
    'WithdrawalWalletApplied',
    WITHDRAWAL_WALLET_APPLIED_EVENT_DISCRIMINATOR,
    getWithdrawalWalletAppliedEventDecoder(),
  ),
  define(
    'WithdrawalWalletQueued',
    WITHDRAWAL_WALLET_QUEUED_EVENT_DISCRIMINATOR,
    getWithdrawalWalletQueuedEventDecoder(),
  ),
  define('Withdrawn', WITHDRAWN_EVENT_DISCRIMINATOR, getWithdrawnEventDecoder()),
] as const;

export type ChainEventBody = ReturnType<(typeof EVENT_DECODERS)[number]['decode']>;
export type EventName = ChainEventBody['name'];

const PROGRAM_WIDE: ReadonlyArray<EventName> = [
  'ConfigCreated',
  'ProgramPauseLifted',
  'ProgramPauseSet',
];

/** The events that belong to one allowance, which are the ones we store. */
export const ALLOWANCE_EVENT_NAMES: ReadonlyArray<EventName> = EVENT_DECODERS.map(
  (entry) => entry.name,
).filter((name) => !PROGRAM_WIDE.includes(name));

export interface EventKey {
  readonly signature: Signature;
  readonly outerIndex: number;
  /** Position among the inner instructions of that outer instruction. */
  readonly innerIndex: number;
}

export interface ChainEvent {
  readonly key: EventKey;
  readonly slot: bigint;
  /** `null` for the events of the program's own config. */
  readonly allowance: Address | null;
  readonly body: ChainEventBody;
  /** The instruction data as the chain holds it. */
  readonly bytes: Uint8Array;
}

const isEvent = (bytes: Uint8Array): boolean => containsBytes(bytes, EVENT_IX_TAG, 0);

/** Decodes the data of one event self-call, tag included. */
export function decodeEventData(bytes: Uint8Array): ChainEventBody {
  const entry = EVENT_DECODERS.find(
    ({ discriminator }) =>
      bytes.length >= EVENT_IX_TAG.length + DISCRIMINATOR_BYTES &&
      containsBytes(bytes, discriminator, EVENT_IX_TAG.length),
  );
  if (!isEvent(bytes) || entry === undefined) throw new EventDecodeError('unknown_event');
  return entry.decode(bytes);
}

export const allowanceOf = (body: ChainEventBody): Address | null =>
  'allowance' in body.data ? body.data.allowance : null;

/**
 * An event is an inner instruction to our program that starts with the event tag, in a transaction
 * that succeeded. The program accepts that call only from its own event address, so nobody else
 * can make one. Log lines are never read.
 */
export function decodeEvents(transaction: ChainTransaction, programId: Address): ChainEvent[] {
  if (transaction.failed) return [];
  const { signature, slot } = transaction;
  return transaction.inner.flatMap(({ outerIndex, instructions }) =>
    instructions.flatMap((instruction, innerIndex) => {
      if (instruction.programId !== programId || !isEvent(instruction.data)) return [];
      const body = decodeEventData(instruction.data);
      const key = { signature, outerIndex, innerIndex };
      return [{ key, slot, allowance: allowanceOf(body), body, bytes: instruction.data }];
    }),
  );
}
