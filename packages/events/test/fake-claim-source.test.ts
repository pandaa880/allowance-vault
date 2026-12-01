import { describe, expect, it } from 'vitest';
import {
  createFakeClaimSource,
  type ClaimReleased,
  type ClaimStarter,
  type StartOutcome,
} from '../src/index.js';

const event = (claimId: string): ClaimReleased => ({
  claimId,
  scope: 'period-1',
  currency: 'USDC',
  amount: '1234567',
});

/** Starts each claim id once, like the workflow id rule does, and records every call. */
function recordingStarter(): ClaimStarter & { readonly calls: string[] } {
  const started = new Set<string>();
  const calls: string[] = [];
  return {
    calls,
    async start(e): Promise<StartOutcome> {
      calls.push(e.claimId);
      if (started.has(e.claimId)) return 'duplicate';
      started.add(e.claimId);
      return 'started';
    },
  };
}

describe('fake ClaimReleased source', () => {
  it('delivers each event once with no knobs set', async () => {
    const starter = recordingStarter();
    const source = createFakeClaimSource({ starter });
    expect(await source.publish([event('a'), event('b')])).toEqual([
      { claimId: 'a', outcome: 'started' },
      { claimId: 'b', outcome: 'started' },
    ]);
  });

  it('duplicates: extra copies reach the starter and come back duplicate', async () => {
    const starter = recordingStarter();
    const source = createFakeClaimSource({ starter, knobs: { duplicates: 2 } });
    const deliveries = await source.publish([event('a')]);
    expect(deliveries.map((d) => d.outcome)).toEqual(['started', 'duplicate', 'duplicate']);
    expect(starter.calls).toEqual(['a', 'a', 'a']);
  });

  it('reorder: a batch arrives in reverse order', async () => {
    const starter = recordingStarter();
    const source = createFakeClaimSource({ starter, knobs: { reorder: true } });
    await source.publish([event('a'), event('b'), event('c')]);
    expect(starter.calls).toEqual(['c', 'b', 'a']);
  });

  it('drop: a lost event never reaches the starter, a redelivery does', async () => {
    const starter = recordingStarter();
    const source = createFakeClaimSource({ starter, knobs: { drop: new Set(['a']) } });
    expect(await source.publish([event('a'), event('b')])).toEqual([
      { claimId: 'a', outcome: 'dropped' },
      { claimId: 'b', outcome: 'started' },
    ]);
    expect(starter.calls).toEqual(['b']);
    expect(await source.redeliver(event('a'))).toEqual({ claimId: 'a', outcome: 'started' });
  });

  it('delay: waits before every delivery, duplicates included', async () => {
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
    };
    const source = createFakeClaimSource({
      starter: recordingStarter(),
      knobs: { delayMs: 250, duplicates: 1 },
      sleep,
    });
    await source.publish([event('a')]);
    expect(waits).toEqual([250, 250]);
  });

  it('refuses knobs that cannot mean anything', () => {
    const starter = recordingStarter();
    expect(() => createFakeClaimSource({ starter, knobs: { duplicates: -1 } })).toThrow(RangeError);
    expect(() => createFakeClaimSource({ starter, knobs: { duplicates: 1.5 } })).toThrow(
      RangeError,
    );
    expect(() => createFakeClaimSource({ starter, knobs: { delayMs: Number.NaN } })).toThrow(
      RangeError,
    );
  });
});
