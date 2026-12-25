import type { Base64EncodedWireTransaction } from '@solana/kit';
import * as fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { land, resume } from '../src/landing/land.js';
import type { FinalizedHeight, LandingOutcome, SendResult } from '../src/index.js';
import { InMemoryRecordStore } from '../src/testing/in-memory-record-store.js';
import { FakeClock } from './support/fake-clock.js';
import { FakeRpc, finalized } from './support/fake-rpc.js';
import { LAST_VALID, signedTransaction } from './support/transactions.js';

/** Blocks between a block and its finalization. */
const FINALITY = 32n;
const SLOT_OFFSET = 1000n;
const PROGRAM_ERROR = { InstructionError: [1, { Custom: 6033 }] };

// One node answer. A node may be silent or behind, but it never lies about how far behind it is.
const answer = fc.record({
  silent: fc.boolean(),
  refuses: fc.boolean(),
  lag: fc.bigInt({ min: 0n, max: 60n }),
});

const scenarios = fc.record({
  /** The block the transaction lands in, if it is ever sent; `null`: it never lands. */
  landsAt: fc.option(fc.bigInt({ min: 1n, max: LAST_VALID }), { nil: null }),
  fails: fc.boolean(),
  /** Seen on a fork that is later dropped. */
  forkSeen: fc.boolean(),
  startHeight: fc.bigInt({ min: 0n, max: 140n }),
  blocksPerSleep: fc.bigInt({ min: 1n, max: 30n }),
  answers: fc.array(answer, { minLength: 1, maxLength: 80 }),
});

type World = typeof scenarios extends fc.Arbitrary<infer T> ? T : never;

class WorldRpc extends FakeRpc {
  private calls = 0;
  private sent = false;

  constructor(private readonly world: World) {
    super();
    // A transaction from before this run was broadcast by whoever ran it, if it landed.
    this.height = world.startHeight;
    this.onSend = () => this.send();
    this.onStatus = (searchHistory) => this.status(searchHistory);
    this.onHeight = () => this.finalizedHeight();
  }

  /** Whether the chain will ever hold the transaction. */
  get truth(): 'landed' | 'failed' | 'never' {
    if (!this.sent || this.world.landsAt === null) return 'never';
    return this.world.fails ? 'failed' : 'landed';
  }

  private next() {
    const next = this.world.answers[this.calls % this.world.answers.length];
    this.calls += 1;
    if (next === undefined) throw new Error('no answer');
    // A run of silent answers ends, so every world reaches a verdict or the watch limit.
    if (next.silent) throw new Error('fetch failed');
    return next;
  }

  private send(): SendResult {
    const inTime = this.world.landsAt !== null && this.height < this.world.landsAt;
    // The bytes reach the chain even when the answer is lost.
    if (inTime) this.sent = true;
    const { refuses } = this.next();
    // A node refuses only what it did not broadcast on the first try.
    if (refuses && (this.sends.length > 1 || !inTime)) {
      return { kind: 'refused', error: PROGRAM_ERROR, alreadyProcessed: false };
    }
    return { kind: 'sent' };
  }

  private status(searchHistory: boolean) {
    const { lag } = this.next();
    const at = this.height > lag ? this.height - lag : 0n;
    const slot = at + SLOT_OFFSET;
    const landsAt = this.truth === 'never' ? null : this.world.landsAt;
    if (landsAt === null || at < landsAt) {
      const onFork = this.world.forkSeen && at < LAST_VALID && at % 3n === 0n;
      const seen = { slot, confirmationStatus: 'confirmed', error: null } as const;
      return this.found(onFork ? seen : null, slot);
    }
    if (at < landsAt + FINALITY) {
      return this.found({ slot, confirmationStatus: 'confirmed', error: null }, slot);
    }
    const tooOld = !searchHistory && at - landsAt > 150n;
    return this.found(tooOld ? null : finalized(this.world.fails ? PROGRAM_ERROR : null), slot);
  }

  private finalizedHeight(): FinalizedHeight {
    const { lag } = this.next();
    const tip = this.height - FINALITY - lag;
    const blockHeight = tip > 0n ? tip : 0n;
    return { slot: blockHeight + SLOT_OFFSET, blockHeight };
  }
}

let signed: Awaited<ReturnType<typeof signedTransaction>>;
beforeAll(async () => {
  signed = await signedTransaction();
});

/** What the chain must hold for an outcome to be true; `unknown` claims nothing. */
const CLAIMED = {
  expired: 'never',
  rejected: 'never',
  landed: 'landed',
  failed: 'failed',
} as const;

function expectTruth(outcome: LandingOutcome, rpc: WorldRpc): void {
  const claimed = outcome.outcome === 'unknown' ? rpc.truth : CLAIMED[outcome.outcome];
  expect({ outcome: outcome.outcome, truth: rpc.truth }).toEqual({
    outcome: outcome.outcome,
    truth: claimed,
  });
}

describe('landing over a flaky node', () => {
  it('never contradicts the chain and never sends two different byte strings', async () => {
    await fc.assert(
      fc.asyncProperty(scenarios, async (scenario) => {
        const rpc = new WorldRpc(scenario);
        const clock = new FakeClock();
        clock.onSleep = () => {
          rpc.height += scenario.blocksPerSleep;
        };
        const store = new InMemoryRecordStore();

        const outcome = await land(signed.transaction, store, rpc, clock);
        expectTruth(outcome, rpc);

        if (outcome.outcome === 'unknown') {
          const record = store.get(signed.signature);
          if (record === undefined) throw new Error('nothing was recorded');
          expectTruth(await resume(record, rpc, clock), rpc);
        }

        const sent: ReadonlyArray<Base64EncodedWireTransaction> = rpc.sends;
        expect(sent.every((wire) => wire === signed.wire)).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });
});
