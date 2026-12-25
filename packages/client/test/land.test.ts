import {
  address,
  appendTransactionMessageInstructions,
  blockhash,
  createTransactionMessage,
  generateKeyPairSigner,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Nonce,
  type TransactionMessageBytes,
} from '@solana/kit';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { land, resume } from '../src/landing/land.js';
import type { LandingRecord, RecordStore } from '../src/landing/ports.js';
import { ALLOWANCE_VAULT_PROGRAM_ADDRESS } from '../src/generated/index.js';
import { InMemoryRecordStore } from '../src/testing/in-memory-record-store.js';
import { FakeClock } from './support/fake-clock.js';
import { FakeRpc, finalized, rpcDown } from './support/fake-rpc.js';
import {
  RecordClosedError,
  RecordMismatchError,
  RecordUncertainError,
} from '../src/landing/record.js';
import { BLOCKHASH_SLOT, LAST_VALID, signedTransaction } from './support/transactions.js';

let signed: Awaited<ReturnType<typeof signedTransaction>>;
let rpc: FakeRpc;
let clock: FakeClock;
let store: InMemoryRecordStore;

beforeAll(async () => {
  signed = await signedTransaction();
});

beforeEach(() => {
  rpc = new FakeRpc();
  clock = new FakeClock();
  store = new InMemoryRecordStore();
});

const run = (signal?: AbortSignal) => land(signed.landing, store, rpc, clock, signal);
const record = (): LandingRecord => ({
  signature: signed.signature,
  wireTransaction: signed.wire,
  lastValidBlockHeight: LAST_VALID,
  blockhashSlot: BLOCKHASH_SLOT,
});
/** As a recovery run does it: the record is already in the store. */
const runResume = async () => {
  await store.save(record());
  return resume(record(), store, rpc, clock);
};
/** The in-memory store with some of its steps replaced. */
const storeWith = (steps: Partial<RecordStore>): RecordStore => ({
  save: (stored) => store.save(stored),
  closeAsRejected: (signature) => store.closeAsRejected(signature),
  markResumed: (signature) => store.markResumed(signature),
  ...steps,
});
const capExceeded = { InstructionError: [1, { Custom: 6033 }] };
const refused = { kind: 'refused', error: capExceeded, alreadyProcessed: false } as const;

/** The transaction is found, finalized, once `sleeps` sleeps have passed. */
function landsAfter(sleeps: number, error: unknown = null): void {
  rpc.onStatus = () => rpc.found(clock.sleeps.length >= sleeps ? finalized(error) : null);
}

describe('recording first', () => {
  it('sends nothing when the record cannot be stored', async () => {
    const broken = storeWith({ save: () => Promise.reject(new Error('disk full')) });

    await expect(land(signed.landing, broken, rpc, clock)).rejects.toThrow(RecordUncertainError);
    expect(rpc.sends).toEqual([]);
  });

  it('lands the same transaction again after a save whose answer was lost', async () => {
    const answerLost = storeWith({
      save: async (stored) => {
        await store.save(stored);
        throw new Error('connection reset');
      },
    });
    await expect(land(signed.landing, answerLost, rpc, clock)).rejects.toThrow(
      RecordUncertainError,
    );
    expect(rpc.sends).toEqual([]);

    // It may have been sent by a recovery run in between, so a refusal proves nothing.
    rpc.onSend = () => refused;
    landsAfter(2);
    expect((await run()).outcome).toBe('landed');
    // Taken by this run, so the first one can no longer close it and report `rejected`.
    expect(await store.closeAsRejected(signed.signature)).toBe('resumed');
  });

  it('refuses a store that returns the record of another transaction', async () => {
    const other = await signedTransaction();
    const confused = storeWith({
      save: async () => ({
        kind: 'already_recorded',
        record: { ...record(), signature: other.signature, wireTransaction: other.wire },
      }),
    });

    await expect(land(signed.landing, confused, rpc, clock)).rejects.toThrow(RecordMismatchError);
    expect(rpc.sends).toEqual([]);
  });

  it('keeps the stored height and slot when landed again with others', async () => {
    await store.save(record());
    rpc.onStatus = () => rpc.found(null);
    const { transaction } = signed;
    const { lifetimeConstraint } = transaction;
    const tooLow = {
      ...transaction,
      lifetimeConstraint: { ...lifetimeConstraint, lastValidBlockHeight: 0n },
    };

    const outcome = await land({ transaction: tooLow, blockhashSlot: 0n }, store, rpc, clock);

    // The chain has not passed the stored height, so it can still land.
    expect(outcome.outcome).toBe('unknown');
  });

  it('refuses a nonce transaction that is labelled with a blockhash lifetime', async () => {
    const data = new Uint8Array([4, 0, 0, 0]);
    const programAddress = address('11111111111111111111111111111111');
    const disguised = await signedTransaction([{ programAddress, data }]);

    await expect(land(disguised.landing, store, rpc, clock)).rejects.toThrow(/durable nonce/);
    expect(store.get(disguised.signature)).toBeUndefined();
  });

  it('records the signature, bytes and last valid height before the first send', async () => {
    let recordedAtFirstSend: LandingRecord | undefined;
    rpc.onSend = () => {
      recordedAtFirstSend ??= store.get(signed.signature);
      return { kind: 'sent' };
    };
    landsAfter(1);

    await run();

    expect(recordedAtFirstSend).toEqual(record());
  });

  it('refuses a durable nonce, which would never expire', async () => {
    const nonce = {
      ...signed.transaction,
      lifetimeConstraint: {
        nonce: z.custom<Nonce>().parse('abc'),
        nonceAccountAddress: ALLOWANCE_VAULT_PROGRAM_ADDRESS,
      },
    };

    await expect(
      land({ ...signed.landing, transaction: nonce }, store, rpc, clock),
    ).rejects.toThrow(/blockhash lifetime/i);
    expect(rpc.sends).toEqual([]);
  });

  it('refuses a transaction that lacks a signature', async () => {
    const unsigned = {
      ...signed.transaction,
      signatures: Object.fromEntries(
        Object.keys(signed.transaction.signatures).map((signer) => [signer, null]),
      ),
    };

    await expect(
      land({ ...signed.landing, transaction: unsigned }, store, rpc, clock),
    ).rejects.toThrow(/signature/i);
    expect(rpc.sends).toEqual([]);
  });
});

/** What `land` did with a transaction it was meant to refuse. */
async function attempt(transaction: typeof signed.transaction, blockhashSlot = BLOCKHASH_SLOT) {
  const save = vi.spyOn(store, 'save');
  const error: unknown = await land({ transaction, blockhashSlot }, store, rpc, clock).catch(
    (thrown: unknown) => thrown,
  );
  return { error: String(error), stored: save.mock.calls.length, sent: rpc.sends.length };
}
const refusedUntouched = (reason: RegExp) => ({
  error: expect.stringMatching(reason),
  stored: 0,
  sent: 0,
});

describe('a transaction or limit that must not be stored', () => {
  it('refuses a negative last valid height', async () => {
    const changed = { ...signed.transaction.lifetimeConstraint, lastValidBlockHeight: -1n };

    expect(await attempt({ ...signed.transaction, lifetimeConstraint: changed })).toEqual(
      refusedUntouched(/lastValidBlockHeight/),
    );
  });

  it('refuses a negative blockhash slot', async () => {
    expect(await attempt(signed.transaction, -1n)).toEqual(refusedUntouched(/blockhashSlot/));
  });

  it('refuses a lifetime whose blockhash is not the one in the bytes', async () => {
    const changed = {
      blockhash: blockhash('11111111111111111111111111111111'),
      lastValidBlockHeight: LAST_VALID,
    };

    expect(await attempt({ ...signed.transaction, lifetimeConstraint: changed })).toEqual(
      refusedUntouched(/blockhash/),
    );
  });

  it('refuses a version 1 message', async () => {
    const feePayer = await generateKeyPairSigner();
    const message = pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayerSigner(feePayer, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: blockhash('4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM'),
            lastValidBlockHeight: LAST_VALID,
          },
          m,
        ),
      (m) =>
        appendTransactionMessageInstructions(
          [{ programAddress: ALLOWANCE_VAULT_PROGRAM_ADDRESS }],
          m,
        ),
    );

    expect(await attempt(await signTransactionMessageWithSigners(message))).toEqual(
      refusedUntouched(/version 1/),
    );
  });

  it('refuses an instruction whose program is not in the message', async () => {
    const compiled = getCompiledTransactionMessageDecoder().decode(signed.transaction.messageBytes);
    if (compiled.version !== 0) throw new Error('expected a version 0 message');
    const broken = {
      ...compiled,
      instructions: compiled.instructions.map((i) => ({ ...i, programAddressIndex: 200 })),
    };
    const messageBytes = getCompiledTransactionMessageEncoder().encode(broken);

    const transaction = {
      ...signed.transaction,
      messageBytes: z.custom<TransactionMessageBytes>().parse(messageBytes),
    };
    expect(await attempt(transaction)).toEqual(refusedUntouched(/program/));
  });

  it.each([
    ['a zero interval', { intervalMs: 0, watchLimitMs: 1000 }],
    ['a negative interval', { intervalMs: -1, watchLimitMs: 1000 }],
    ['an endless interval', { intervalMs: Infinity, watchLimitMs: 1000 }],
    ['a negative watch limit', { intervalMs: 1000, watchLimitMs: -1 }],
    ['an endless watch limit', { intervalMs: 1000, watchLimitMs: Infinity }],
    ['a watch limit that is not a number', { intervalMs: 1000, watchLimitMs: Number.NaN }],
  ])('refuses %s, in `land` and in `resume`', async (_name, limits) => {
    await expect(land(signed.landing, store, rpc, clock, undefined, limits)).rejects.toThrow(
      RangeError,
    );
    expect(store.get(signed.signature)).toBeUndefined();
    await store.save(record());
    await expect(resume(record(), store, rpc, clock, undefined, limits)).rejects.toThrow(
      RangeError,
    );
    expect(rpc.sends).toEqual([]);
  });

  it('allows a watch limit of zero: one round, then `unknown`', async () => {
    const outcome = await land(signed.landing, store, rpc, clock, undefined, {
      intervalMs: 1000,
      watchLimitMs: 0,
    });

    expect(outcome.outcome).toBe('unknown');
    expect(rpc.sends).toHaveLength(1);
  });
});

describe('a refusal closes the record', () => {
  const notFound = {
    kind: 'refused',
    error: 'BlockhashNotFound',
    alreadyProcessed: false,
  } as const;

  it('is not `rejected` when a recovery run sent it while `land` was stalled', async () => {
    let recovered: Awaited<ReturnType<typeof resume>> | undefined;
    const stalled = storeWith({
      save: async (stored) => {
        const saved = await store.save(stored);
        landsAfter(0);
        recovered = await resume(record(), store, rpc, clock);
        rpc.onSend = () => notFound;
        return saved;
      },
    });

    const outcome = await land(signed.landing, stalled, rpc, clock);

    expect(recovered?.outcome).toBe('landed');
    expect(outcome.outcome).toBe('landed');
  });

  it('closes a rejected record, which `resume` then never sends', async () => {
    rpc.onSend = () => refused;
    expect((await run()).outcome).toBe('rejected');

    await expect(resume(record(), store, rpc, clock)).rejects.toThrow(RecordClosedError);
    expect(rpc.sends).toHaveLength(1);
  });

  it('never sends a closed record when `land` is called with it again', async () => {
    rpc.onSend = () => refused;
    await run();
    rpc.onSend = () => ({ kind: 'sent' });

    await expect(run()).rejects.toThrow(RecordClosedError);
    expect(rpc.sends).toHaveLength(1);
  });

  it('is not `rejected` when closing errors, and sends no more', async () => {
    rpc.onSend = () => refused;
    const failing = storeWith({
      closeAsRejected: () => Promise.reject(new Error('lost the database')),
    });

    const outcome = await land(signed.landing, failing, rpc, clock);

    // The close may have happened, so this run must not send again.
    expect(outcome).toMatchObject({ outcome: 'unknown', lastError: expect.any(Error) });
    expect(rpc.sends).toHaveLength(1);
  });

  it('sends nothing on resume when marking errors', async () => {
    await store.save(record());
    const failing = storeWith({
      markResumed: () => Promise.reject(new Error('lost the database')),
    });

    await expect(resume(record(), failing, rpc, clock)).rejects.toThrow('lost the database');
    expect(rpc.sends).toEqual([]);
  });

  it('allows resuming twice', async () => {
    landsAfter(0);

    expect((await runResume()).outcome).toBe('landed');
    expect((await runResume()).outcome).toBe('landed');
  });
});

describe('the in-memory store', () => {
  beforeEach(async () => {
    await store.save(record());
  });

  it('lets only the close win when it comes first', async () => {
    const results = await Promise.all([
      store.closeAsRejected(signed.signature),
      store.markResumed(signed.signature),
    ]);

    expect(results).toEqual(['closed', 'closed']);
  });

  it('lets only the mark win when it comes first', async () => {
    const results = await Promise.all([
      store.markResumed(signed.signature),
      store.closeAsRejected(signed.signature),
    ]);

    expect(results).toEqual(['resumed', 'resumed']);
  });

  it('refuses to close or mark what was never saved', async () => {
    const other = await signedTransaction();

    await expect(store.closeAsRejected(other.signature)).rejects.toThrow(/no record/);
    await expect(store.markResumed(other.signature)).rejects.toThrow(/no record/);
  });
});

describe('history that does not reach back far enough', () => {
  beforeEach(() => {
    rpc.height = LAST_VALID + 500n;
  });

  it('is never `expired` for a landed transaction the node has pruned', async () => {
    // The node no longer holds the block the transaction landed in, so the lookup is empty.
    rpc.onFirstBlock = () => BLOCKHASH_SLOT + 100n;

    const outcome = await runResume();

    expect(outcome).toEqual({
      outcome: 'unknown',
      signature: signed.signature,
      reason: 'history_too_short',
    });
    expect(clock.sleeps).toEqual([]);
  });

  it('measures from the stored slot when landed again with a later one', async () => {
    await store.save(record());
    rpc.onFirstBlock = () => BLOCKHASH_SLOT + 50n;
    const later = { ...signed.landing, blockhashSlot: BLOCKHASH_SLOT + 100n };

    const outcome = await land(later, store, rpc, clock);

    expect(outcome).toMatchObject({ outcome: 'unknown', reason: 'history_too_short' });
  });

  it('is `expired` when the oldest block is the one the blockhash was read at', async () => {
    rpc.onFirstBlock = () => BLOCKHASH_SLOT;

    expect((await run()).outcome).toBe('expired');
  });

  it('is `unknown` when the oldest block is one newer', async () => {
    rpc.onFirstBlock = () => BLOCKHASH_SLOT + 1n;

    expect(await run()).toMatchObject({ outcome: 'unknown', reason: 'history_too_short' });
  });

  it('is not `expired` when the oldest block cannot be read', async () => {
    rpc.onFirstBlock = rpcDown;

    expect(await run()).toMatchObject({ outcome: 'unknown', reason: 'timed_out' });
  });

  it('asks for the oldest block after the empty lookup', async () => {
    const calls: string[] = [];
    rpc.onStatus = (searchHistory) => {
      if (searchHistory) calls.push('final lookup');
      return rpc.found(null);
    };
    rpc.onFirstBlock = () => {
      calls.push('first block');
      return 0n;
    };

    await run();

    expect(calls).toEqual(['final lookup', 'first block']);
  });
});

describe('rebroadcasting and watching', () => {
  it('sends identical bytes every two seconds until the transaction is finalized', async () => {
    landsAfter(4);

    const outcome = await run();

    expect(outcome).toEqual({ outcome: 'landed', signature: signed.signature, slot: 1020n });
    expect(rpc.sends.length).toBeGreaterThanOrEqual(4);
    expect(new Set(rpc.sends)).toEqual(new Set([signed.wire]));
    expect(clock.sleeps.every((milliseconds) => milliseconds === 2000)).toBe(true);
  });

  it.each(['processed', 'confirmed'] as const)('treats %s as still pending', async (level) => {
    rpc.onStatus = () =>
      rpc.found(
        clock.sleeps.length >= 3
          ? finalized()
          : { slot: 1020n, confirmationStatus: level, error: null },
      );

    const outcome = await run();

    expect(outcome.outcome).toBe('landed');
    expect(clock.sleeps).toHaveLength(3);
  });

  it('does not report a failure seen below finalized', async () => {
    rpc.onStatus = () =>
      rpc.found(
        clock.sleeps.length >= 2
          ? finalized()
          : { slot: 1020n, confirmationStatus: 'confirmed', error: capExceeded },
      );

    expect((await run()).outcome).toBe('landed');
  });

  it('keeps going when a seen transaction disappears on a fork', async () => {
    const seen = { slot: 1020n, confirmationStatus: 'confirmed', error: null } as const;
    rpc.onStatus = () => {
      const sleeps = clock.sleeps.length;
      if (sleeps === 0) return rpc.found(seen);
      return rpc.found(sleeps >= 4 ? finalized() : null);
    };

    const outcome = await run();

    expect(outcome.outcome).toBe('landed');
    expect(rpc.sends.length).toBeGreaterThanOrEqual(4);
  });

  it('reports a finalized error as the named program error', async () => {
    landsAfter(1, capExceeded);

    expect(await run()).toMatchObject({
      outcome: 'failed',
      slot: 1020n,
      failure: { kind: 'program', name: 'CapExceeded', code: 6033 },
    });
  });
});

describe('a refused simulation', () => {
  it('is `rejected` on the very first send', async () => {
    rpc.onSend = () => refused;

    expect(await run()).toMatchObject({
      outcome: 'rejected',
      signature: signed.signature,
      failure: { kind: 'program', name: 'CapExceeded' },
    });
    expect(rpc.sends).toHaveLength(1);
  });

  it('changes nothing on a later send', async () => {
    rpc.onSend = (send) => (send === 1 ? { kind: 'sent' } : refused);
    landsAfter(3);

    expect((await run()).outcome).toBe('landed');
  });

  it('changes nothing on resume', async () => {
    rpc.onSend = () => refused;
    landsAfter(3);

    expect((await runResume()).outcome).toBe('landed');
    expect(clock.sleeps).toHaveLength(3);
  });

  it('is not `rejected` when the node says it was already processed', async () => {
    rpc.onSend = () => ({ kind: 'refused', error: 'AlreadyProcessed', alreadyProcessed: true });
    landsAfter(1);

    expect((await run()).outcome).toBe('landed');
  });

  it('is not `rejected` when the transaction was recorded by an earlier run', async () => {
    await store.save(record());
    rpc.onSend = () => refused;
    landsAfter(2);

    expect((await run()).outcome).toBe('landed');
  });

  it('is not `rejected` when the first send got no answer', async () => {
    rpc.onSend = (send) => (send === 1 ? rpcDown() : refused);
    landsAfter(2);

    expect((await run()).outcome).toBe('landed');
  });
});

describe('a first send that times out', () => {
  it('is followed until the transaction lands', async () => {
    rpc.onSend = (send) => (send === 1 ? rpcDown() : { kind: 'sent' });
    landsAfter(2);

    expect((await run()).outcome).toBe('landed');
  });
});

describe('expiry', () => {
  it('keeps watching while the finalized height equals the last valid height', async () => {
    rpc.height = LAST_VALID;

    const outcome = await run();

    expect(outcome).toMatchObject({ outcome: 'unknown', reason: 'timed_out' });
    expect(rpc.lookups).not.toContain(true);
  });

  it('is `expired` one block later, after an empty lookup with history', async () => {
    rpc.height = LAST_VALID + 1n;
    const calls: string[] = [];
    const heightAnswer = rpc.onHeight;
    rpc.onHeight = () => {
      calls.push('height');
      return heightAnswer();
    };
    rpc.onStatus = (searchHistory) => {
      if (searchHistory) calls.push('final lookup');
      return rpc.found(null);
    };

    expect(await run()).toEqual({ outcome: 'expired', signature: signed.signature });
    expect(calls).toEqual(['height', 'final lookup']);
  });

  it('stops rebroadcasting once the blockhash has run out', async () => {
    rpc.height = LAST_VALID + 1n;
    rpc.onStatus = () => rpc.found(null, 0n);

    await run();

    expect(rpc.sends).toHaveLength(1);
  });

  it('finds a transaction of the last valid block in the final lookup', async () => {
    rpc.height = LAST_VALID + 1n;
    rpc.onStatus = (searchHistory) => rpc.found(searchHistory ? finalized() : null);

    expect((await run()).outcome).toBe('landed');
  });

  it('is not `expired` while the final lookup sees the transaction below finalized', async () => {
    rpc.height = LAST_VALID + 1n;
    rpc.onStatus = () =>
      rpc.found(
        clock.sleeps.length >= 2
          ? finalized()
          : { slot: 1020n, confirmationStatus: 'confirmed', error: null },
      );

    expect((await run()).outcome).toBe('landed');
  });

  it('is not `expired` when the final lookup errors', async () => {
    rpc.height = LAST_VALID + 1n;
    rpc.onStatus = (searchHistory) => (searchHistory ? rpcDown() : rpc.found(null));

    expect((await run()).outcome).toBe('unknown');
  });

  it('is not `expired` when the final lookup is from an older slot than the height', async () => {
    rpc.height = LAST_VALID + 1n;
    rpc.onStatus = () => rpc.found(null, rpc.slot() - 1n);

    expect((await run()).outcome).toBe('unknown');
  });
});

describe('not knowing', () => {
  it('is `unknown` when the RPC is down the whole time, and resume finds the outcome', async () => {
    rpc.onSend = rpcDown;
    rpc.onStatus = rpcDown;
    rpc.onHeight = rpcDown;

    const outcome = await run();

    expect(outcome).toMatchObject({ outcome: 'unknown', reason: 'timed_out' });
    expect(outcome).toHaveProperty('lastError.message', 'fetch failed');
    expect(clock.time).toBe(120_000);

    rpc = new FakeRpc();
    landsAfter(0);
    expect((await runResume()).outcome).toBe('landed');
  });

  it('is `unknown` when the caller aborts, and resume can still call it expired', async () => {
    const controller = new AbortController();
    clock.onSleep = () => controller.abort();

    expect(await run(controller.signal)).toMatchObject({ outcome: 'unknown', reason: 'aborted' });
    expect(rpc.sends).toHaveLength(1);

    rpc.height = LAST_VALID + 1n;
    expect((await runResume()).outcome).toBe('expired');
  });

  it('records but does not send when the caller has already aborted', async () => {
    const outcome = await run(AbortSignal.abort());

    expect(outcome).toMatchObject({ outcome: 'unknown', reason: 'aborted' });
    expect(rpc.sends).toEqual([]);
    expect(store.get(signed.signature)).toEqual(record());
  });

  it('returns at once when the caller aborts during a call that hangs', async () => {
    const controller = new AbortController();
    rpc.sendTransaction = () => {
      controller.abort();
      return new Promise(() => {});
    };

    expect(await run(controller.signal)).toMatchObject({ outcome: 'unknown', reason: 'aborted' });
  });

  it('takes the watch limit and interval from the caller', async () => {
    const outcome = await land(signed.landing, store, rpc, clock, undefined, {
      watchLimitMs: 9000,
      intervalMs: 3000,
    });

    expect(outcome.outcome).toBe('unknown');
    expect(clock.sleeps).toEqual([3000, 3000, 3000]);
  });
});

describe('resume', () => {
  it('sends the recorded bytes after a crash between recording and sending', async () => {
    await store.save(record());
    landsAfter(1);

    expect((await runResume()).outcome).toBe('landed');
    expect(rpc.sends[0]).toBe(signed.wire);
  });

  it('refuses a record whose signature is not the one in its bytes', async () => {
    const other = await signedTransaction();
    const mixed = { ...record(), signature: other.signature };

    await expect(resume(mixed, store, rpc, clock)).rejects.toThrow(/does not belong/);
    expect(rpc.sends).toEqual([]);
  });

  it('refuses a record that is not well formed', async () => {
    const malformed = { ...record(), lastValidBlockHeight: -1n };

    await expect(resume(malformed, store, rpc, clock)).rejects.toThrow(/lastValidBlockHeight/);
    expect(rpc.sends).toEqual([]);
  });
});
