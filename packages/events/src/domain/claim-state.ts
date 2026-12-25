// A claim's state from the set of its events. Their order is not used (ADR 0018, point 9).
import { ClaimState } from '@allowance-vault/client';
import type { EventName } from './chain-events.js';

/** Latest in a claim's life first: the first one present decides. */
const DECIDING: ReadonlyArray<readonly [EventName, ClaimState]> = [
  ['ClaimRefunded', ClaimState.Refunded],
  ['PayoutConfirmed', ClaimState.PartnerConfirmed],
  ['PayoutFailed', ClaimState.PayoutFailed],
  ['ClaimReleased', ClaimState.Released],
  ['ClaimRejected', ClaimState.Rejected],
  ['ClaimCancelled', ClaimState.Cancelled],
  ['ClaimExpired', ClaimState.Expired],
  ['ClaimApproved', ClaimState.Approved],
  ['ClaimRequested', ClaimState.Requested],
];

export function claimState(events: ReadonlyArray<EventName>): ClaimState | undefined {
  const present = new Set(events);
  return DECIDING.find(([name]) => present.has(name))?.[1];
}
