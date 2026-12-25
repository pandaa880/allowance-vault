import * as vault from '@allowance-vault/client';
import { address, type Address } from '@solana/kit';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { startChainPartner, type ChainPartner } from '../support/chain-partner.js';
import { AMOUNT } from '../support/claims.js';

const { ClaimState } = vault;
const CLAIMS = 3;

const step = fc.oneof(
  { weight: 10, arbitrary: fc.constant({ kind: 'tick' } as const) },
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant('pay' as const), claim: fc.nat(CLAIMS - 1) }),
  },
  fc.record({
    kind: fc.constant('level' as const),
    level: fc.constantFrom('processed' as const, 'confirmed' as const, 'finalized' as const),
  }),
  fc.record({ kind: fc.constant('cancel' as const), claim: fc.nat(CLAIMS - 1) }),
  fc.record({ kind: fc.constant('expire' as const), claim: fc.nat(CLAIMS - 1) }),
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant('reverse' as const), claim: fc.nat(CLAIMS - 1) }),
  },
  fc.record({ kind: fc.constant('loseAnswers' as const), on: fc.boolean() }),
  fc.record({ kind: fc.constant('hold' as const), on: fc.boolean() }),
  fc.constant({ kind: 'deliver' } as const),
  // A tick that is not awaited, so that later steps happen while it is under way.
  { weight: 4, arbitrary: fc.constant({ kind: 'overlap' } as const) },
  fc.record({
    kind: fc.constant('failReads' as const),
    claim: fc.nat(CLAIMS - 1),
    on: fc.boolean(),
  }),
  fc.record({ kind: fc.constant('pause' as const), on: fc.boolean() }),
);
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

async function apply(
  test: ChainPartner,
  claims: Address[],
  action: Step,
  underWay: Promise<void>[],
): Promise<void> {
  const claim = 'claim' in action ? claims[action.claim] : undefined;
  if (action.kind === 'overlap') {
    underWay.push(test.worker.tick());
    test.clock.advance(3000);
  } else if (action.kind === 'pause') {
    test.chain.paused = action.on;
  } else if (action.kind === 'failReads') {
    if (claim === undefined) return;
    if (action.on) test.chain.failingReads.add(claim);
    else test.chain.failingReads.delete(claim);
  } else if (action.kind === 'tick') {
    await test.worker.tick();
    test.clock.advance(3000);
  } else if (action.kind === 'loseAnswers') {
    test.chain.loseSendAnswers = action.on;
  } else if (action.kind === 'hold') {
    test.chain.holdSends = action.on;
  } else if (action.kind === 'level') {
    test.chain.level = action.level;
  } else if (action.kind === 'deliver') {
    test.chain.deliver();
  } else if (claim !== undefined) {
    await onClaim(test, claim, action.kind);
  }
}

async function onClaim(
  test: ChainPartner,
  claim: Address,
  kind: 'pay' | 'cancel' | 'expire' | 'reverse',
): Promise<void> {
  if (kind === 'pay') {
    await test.pay(claim);
  } else if (kind === 'reverse') {
    const found = await test.store.findClaimPayout(claim);
    if (found) await test.partner.reversePayout(found.payout.id, 'other');
  } else if (test.chain.claim(claim).state === ClaimState.Approved) {
    // As the program: only a claim that released nothing can end this way.
    test.chain.setState(claim, kind === 'cancel' ? ClaimState.Cancelled : ClaimState.Expired);
  }
}

describe('claim worker, in any order of events', () => {
  it.each(['paid', 'failed'] as const)(
    'never pays INR without a finalized capture, and settles to the right USDC (%s)',
    async (outcome) => {
      const seen = { capture: 0, confirm: 0, fail: 0, refund: 0 };
      await fc.assert(
        fc.asyncProperty(fc.array(step, { maxLength: 60, size: 'max' }), async (steps) => {
          const test = await startChainPartner({ outcome });
          const claims = await Promise.all(
            Array.from({ length: CLAIMS }, (_, number) => test.chain.addClaim(BigInt(number))),
          );
          // Each time INR went out: for which claim, and after how many captures of it.
          const payments: { claim: Address; captures: number }[] = [];
          const settlePayout = test.store.settlePayout.bind(test.store);
          test.store.settlePayout = async (id, status, at) => {
            const moved = await settlePayout(id, status, at);
            if (moved?.status === 'paid') {
              const claim = address(moved.reference);
              payments.push({ claim, captures: test.chain.count('capture', claim) });
            }
            return moved;
          };

          const underWay: Promise<void>[] = [];
          for (const action of steps) await apply(test, claims, action, underWay);
          await Promise.all(underWay);
          test.chain.paused = false;
          test.chain.failingReads.clear();
          test.chain.holdSends = false;
          test.chain.loseSendAnswers = false;
          test.chain.finalize();
          await test.settle(12);
          for (const action of test.chain.executed) seen[action.action] += 1;

          expect(payments.every((payment) => payment.captures === 1)).toBe(true);
          let kept = 0n;
          for (const claim of claims) {
            expect(test.chain.count('capture', claim)).toBeLessThanOrEqual(1);
            expect(test.chain.count('refund', claim)).toBeLessThanOrEqual(1);
            const status = await test.status(claim);
            expect(status).not.toBe('pending');
            // INR went out exactly for the payouts that say so.
            expect(payments.filter((payment) => payment.claim === claim)).toHaveLength(
              status === 'paid' || status === 'reversed' ? 1 : 0,
            );
            kept += status === 'paid' ? AMOUNT : 0n;
          }
          expect(test.chain.partnerBalance).toBe(kept);
          expect(test.chain.vaultBalance).toBe(600_000_000n - kept);
        }),
        { numRuns: 100 },
      );
      // The sequences must really get money moving, or the checks above prove nothing.
      expect(seen.capture).toBeGreaterThan(20);
      expect(seen.refund).toBeGreaterThan(0);
    },
    60_000,
  );
});
