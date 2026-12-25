import type { Base64EncodedWireTransaction } from '@solana/kit';
import * as fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { land, resume } from '../src/landing/land.js';
import { RecordClosedError } from '../src/landing/record.js';
import type { FinalizedHeight, LandingOutcome, RecordStore, SendResult } from '../src/index.js';
import { InMemoryRecordStore } from '../src/testing/in-memory-record-store.js';
import { FakeClock } from './support/fake-clock.js';
import { FakeRpc, finalized } from './support/fake-rpc.js';
import { BLOCKHASH_SLOT, LAST_VALID, signedTransaction } from './support/transactions.js';

/** Blocks between a block and its finalization. */
const FINALITY = 32n;
/** The blockhash was read at height 0. */
const SLOT_OFFSET = BLOCKHASH_SLOT;
/** Blocks the node remembers without searching its history. */
const RECENT = 150n;
const PROGRAM_ERROR = { InstructionError: [1, { Custom: 6033 }] };

// One node answer. A node may be silent or behind, but it never lies about how far behind it is.
const answer = fc.record({
  silent: fc.boolean(),
  refusal: fc.constantFrom(null, null, 'program', 'BlockhashNotFound'),
  lag: fc.bigInt({ min: 0n, max: 60n }),
});

const scenarios = fc.record({
  /** The block the transaction lands in, if it is broadcast in time; `null`: it never lands. */
  landsAt: fc.option(fc.bigInt({ min: 1n, max: LAST_VALID }), { nil: null }),
  fails: fc.boolean(),
  /** Seen on a fork that is later dropped. */
  forkSeen: fc.boolean(),
  startHeight: fc.bigInt({ min: 0n, max: 400n }),
  blocksPerSleep: fc.bigInt({ min: 1n, max: 30n }),
  /** Blocks before this one are gone from the node's history. */
  prunedBelow: fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 200n })),
  /** When a recovery run takes the same record. */
  race: fc.constantFrom('none', 'before first send', 'during first send', 'alongside'),
  answers: fc.array(answer, { minLength: 1, maxLength: 80 }),
});

type Scenario = typeof scenarios extends fc.Arbitrary<infer T> ? T : never;

class WorldRpc extends FakeRpc {
  private calls = 0;
  private broadcast = false;
  /** Runs while the first send of all is still on its way to the node. */
  duringFirstSend: () => Promise<void> = async () => {};

  constructor(private readonly world: Scenario) {
    super();
    this.height = world.startHeight;
    this.onStatus = (searchHistory) => this.status(searchHistory);
    this.onHeight = () => this.finalizedHeight();
    this.onFirstBlock = () => this.firstBlock();
  }

  /** Whether the chain will ever hold the transaction. */
  get truth(): 'landed' | 'failed' | 'never' {
    if (!this.broadcast || this.world.landsAt === null) return 'never';
    return this.world.fails ? 'failed' : 'landed';
  }

  override async sendTransaction(wire: Base64EncodedWireTransaction): Promise<SendResult> {
    this.sends.push(wire);
    if (this.sends.length === 1) await this.duringFirstSend();
    return this.send();
  }

  private next() {
    const next = this.world.answers[this.calls % this.world.answers.length];
    this.calls += 1;
    if (next === undefined) throw new Error('no answer');
    return next;
  }

  /** A refusing node broadcasts nothing. A silent one may still have broadcast. */
  private send(): SendResult {
    const { silent, refusal } = this.next();
    const inTime = this.world.landsAt !== null && this.height < this.world.landsAt;
    if (
      this.truth !== 'never' &&
      this.world.landsAt !== null &&
      this.height >= this.world.landsAt
    ) {
      return { kind: 'refused', error: 'AlreadyProcessed', alreadyProcessed: true };
    }
    if (refusal !== null && !silent) {
      const error = refusal === 'program' ? PROGRAM_ERROR : refusal;
      return { kind: 'refused', error, alreadyProcessed: false };
    }
    if (inTime) this.broadcast = true;
    if (silent) throw new Error('fetch failed');
    return { kind: 'sent' };
  }

  private view() {
    const { silent, lag } = this.next();
    if (silent) throw new Error('fetch failed');
    return lag;
  }

  private status(searchHistory: boolean) {
    const lag = this.view();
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
    const recent = at - landsAt <= RECENT;
    const held = recent || (searchHistory && landsAt >= this.world.prunedBelow);
    return this.found(held ? finalized(this.world.fails ? PROGRAM_ERROR : null) : null, slot);
  }

  private finalizedHeight(): FinalizedHeight {
    const lag = this.view();
    const tip = this.height - FINALITY - lag;
    const blockHeight = tip > 0n ? tip : 0n;
    return { slot: blockHeight + SLOT_OFFSET, blockHeight };
  }

  private firstBlock(): bigint {
    this.view();
    return this.world.prunedBelow === 0n ? 0n : this.world.prunedBelow + SLOT_OFFSET;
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

/** A recovery run, or nothing if the record was closed first. */
async function recover(
  store: InMemoryRecordStore,
  rpc: WorldRpc,
  clock: FakeClock,
): Promise<LandingOutcome | undefined> {
  const record = store.get(signed.signature);
  if (record === undefined) throw new Error('nothing was recorded');
  try {
    return await resume(record, store, rpc, clock);
  } catch (error) {
    if (error instanceof RecordClosedError) return undefined;
    throw error;
  }
}

/** Runs `land` with the recovery run of the scenario, and returns every outcome. */
async function play(scenario: Scenario) {
  const rpc = new WorldRpc(scenario);
  const clock = new FakeClock();
  clock.onSleep = () => {
    rpc.height += scenario.blocksPerSleep;
  };
  const store = new InMemoryRecordStore();
  const recoveries: Promise<LandingOutcome | undefined>[] = [];
  const startRecovery = async () => {
    const recovery = recover(store, rpc, clock);
    recoveries.push(recovery);
    if (scenario.race !== 'alongside') await recovery;
  };
  if (scenario.race === 'during first send') rpc.duringFirstSend = startRecovery;
  const raced: RecordStore = {
    save: async (record) => {
      const saved = await store.save(record);
      if (scenario.race === 'before first send' || scenario.race === 'alongside') {
        await startRecovery();
      }
      return saved;
    },
    closeAsRejected: (signature) => store.closeAsRejected(signature),
    markResumed: (signature) => store.markResumed(signature),
  };

  const landing = await land(signed.landing, raced, rpc, clock);
  const sentWhenReturned = rpc.sends.length;
  const outcomes = [landing, ...(await Promise.all(recoveries))];
  // Whatever happened, a recovery run may come along later.
  outcomes.push(await recover(store, rpc, clock));
  return { rpc, landing, sentWhenReturned, outcomes };
}

describe('landing over a flaky node', () => {
  it('never contradicts the chain, sends one byte string and never sends a rejected one', async () => {
    const seen = new Set<string>();

    await fc.assert(
      fc.asyncProperty(scenarios, async (scenario) => {
        const { rpc, landing, sentWhenReturned, outcomes } = await play(scenario);
        const claims = outcomes.flatMap((outcome) =>
          outcome === undefined || outcome.outcome === 'unknown' ? [] : [outcome.outcome],
        );
        outcomes.forEach((outcome) => outcome && seen.add(outcome.outcome));

        // Every verdict, from either run, agrees with the chain as it ended up.
        expect(claims.map((claim) => CLAIMED[claim])).toEqual(claims.map(() => rpc.truth));
        const sendsAfter = landing.outcome === 'rejected' ? rpc.sends.length : sentWhenReturned;
        expect(sendsAfter).toBe(sentWhenReturned);
        expect(rpc.sends.every((wire) => wire === signed.wire)).toBe(true);
      }),
      { numRuns: 2000 },
    );

    expect([...seen].toSorted()).toEqual(['expired', 'failed', 'landed', 'rejected', 'unknown']);
  }, 60_000); // About 2 s on a laptop and 9 s in CI, over the default limit of 5.
});
