import { ClaimState } from '@allowance-vault/client';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { claimState } from '../../src/domain/claim-state.js';
import type { EventName } from '../../src/domain/chain-events.js';

const CASES: [EventName[], ClaimState | undefined][] = [
  [[], undefined],
  [['ClaimClosed'], undefined],
  [['ClaimRequested'], ClaimState.Requested],
  [['ClaimRequested', 'ClaimApproved'], ClaimState.Approved],
  [['ClaimRequested', 'ClaimReleased'], ClaimState.Released],
  [['ClaimRequested', 'ClaimRejected'], ClaimState.Rejected],
  [['ClaimRequested', 'ClaimApproved', 'ClaimCancelled'], ClaimState.Cancelled],
  [['ClaimRequested', 'ClaimApproved', 'ClaimExpired'], ClaimState.Expired],
  [['ClaimRequested', 'ClaimReleased', 'PayoutConfirmed'], ClaimState.PartnerConfirmed],
  [['ClaimRequested', 'ClaimReleased', 'PayoutFailed'], ClaimState.PayoutFailed],
  [['ClaimReleased', 'PayoutFailed', 'ClaimRefunded'], ClaimState.Refunded],
  [['ClaimReleased', 'PayoutConfirmed', 'ClaimRefunded', 'ClaimClosed'], ClaimState.Refunded],
];

describe("a claim's state from the set of its events", () => {
  it.each(CASES)('%j', (names, state) => {
    expect(claimState(names)).toBe(state);
  });

  it('does not depend on the order', () => {
    const outcome = fc.check(
      fc.property(
        fc
          .constantFrom(...CASES)
          .chain(([names, state]) =>
            fc.tuple(
              fc.shuffledSubarray(names, { minLength: names.length, maxLength: names.length }),
              fc.constant(state),
            ),
          ),
        ([names, state]) => claimState(names) === state,
      ),
    );

    expect(outcome.failed).toBe(false);
  }, 30_000);
});
