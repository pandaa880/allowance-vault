import type { Nonce } from '@solana/kit';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { land } from '../src/landing/land.js';
import { resume } from '../src/landing/land.js';
import type { LandingRecord, RecordStore } from '../src/landing/ports.js';
import { ALLOWANCE_VAULT_PROGRAM_ADDRESS } from '../src/generated/index.js';
import { InMemoryRecordStore } from '../src/testing/in-memory-record-store.js';
import { FakeClock } from './support/fake-clock.js';
import { FakeRpc, finalized, rpcDown } from './support/fake-rpc.js';
import { LAST_VALID, signedTransaction } from './support/transactions.js';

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

const run = (signal?: AbortSignal) => land(signed.transaction, store, rpc, clock, signal);
const record = (): LandingRecord => ({
  signature: signed.signature,
  wireTransaction: signed.wire,
  lastValidBlockHeight: LAST_VALID,
});
const runResume = () => resume(record(), rpc, clock);
const capExceeded = { InstructionError: [1, { Custom: 6033 }] };
const refused = { kind: 'refused', error: capExceeded, alreadyProcessed: false } as const;

/** The transaction is found, finalized, once `sleeps` sleeps have passed. */
function landsAfter(sleeps: number, error: unknown = null): void {
  rpc.onStatus = () => rpc.found(clock.sleeps.length >= sleeps ? finalized(error) : null);
}

describe('recording first', () => {
  it('sends nothing when the record cannot be stored', async () => {
    const broken: RecordStore = { save: () => Promise.reject(new Error('disk full')) };

    await expect(land(signed.transaction, broken, rpc, clock)).rejects.toThrow('disk full');
    expect(rpc.sends).toEqual([]);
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

    await expect(land(nonce, store, rpc, clock)).rejects.toThrow(/blockhash lifetime/i);
    expect(rpc.sends).toEqual([]);
  });

  it('refuses a transaction that lacks a signature', async () => {
    const unsigned = {
      ...signed.transaction,
      signatures: Object.fromEntries(
        Object.keys(signed.transaction.signatures).map((signer) => [signer, null]),
      ),
    };

    await expect(land(unsigned, store, rpc, clock)).rejects.toThrow(/signature/i);
    expect(rpc.sends).toEqual([]);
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
    const outcome = await land(signed.transaction, store, rpc, clock, undefined, {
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
    const other = await signedTransaction(1000);
    const mixed = { ...record(), signature: other.signature };

    await expect(resume(mixed, rpc, clock)).rejects.toThrow(/does not belong/);
    expect(rpc.sends).toEqual([]);
  });

  it('refuses a record that is not well formed', async () => {
    const malformed = { ...record(), lastValidBlockHeight: -1n };

    await expect(resume(malformed, rpc, clock)).rejects.toThrow(/lastValidBlockHeight/);
    expect(rpc.sends).toEqual([]);
  });
});
