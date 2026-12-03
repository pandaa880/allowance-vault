import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimReleased, ClaimStarter, StartOutcome } from './claim-released.js';

/**
 * Faults the fake source injects, so tests can show each one is harmless (ADR 0011, OQ-03).
 * All knobs are deterministic: a test names what goes wrong instead of drawing it at random.
 */
export interface FakeSourceKnobs {
  /** Extra copies of every event, delivered right after the first one. Default 0. */
  readonly duplicates?: number;
  /** Wait before every delivery, in milliseconds. Default 0. */
  readonly delayMs?: number;
  /** Deliver a batch in reverse order. Default false. */
  readonly reorder?: boolean;
  /** Claim ids whose events are lost in `publish`; `redeliver` still delivers them. */
  readonly drop?: ReadonlySet<string>;
}

export interface Delivery {
  readonly claimId: string;
  readonly outcome: StartOutcome | 'dropped';
}

export interface FakeClaimSource {
  /** Delivers a batch through the knobs and reports what happened to every copy. */
  publish(events: readonly ClaimReleased[]): Promise<readonly Delivery[]>;
  /** Delivers one event once (only `delayMs` applies): a late redelivery after a loss. */
  redeliver(event: ClaimReleased): Promise<Delivery>;
}

export interface FakeClaimSourceDeps {
  readonly starter: ClaimStarter;
  readonly knobs?: FakeSourceKnobs;
  /** Injected so tests and the composition root choose the clock. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => delay(ms);

function checkKnobs(knobs: FakeSourceKnobs): void {
  const { duplicates = 0, delayMs = 0 } = knobs;
  if (!Number.isSafeInteger(duplicates) || duplicates < 0) {
    throw new RangeError('duplicates must be a non-negative integer');
  }
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new RangeError('delayMs must be a non-negative number');
  }
}

export function createFakeClaimSource({
  starter,
  knobs = {},
  sleep = defaultSleep,
}: FakeClaimSourceDeps): FakeClaimSource {
  checkKnobs(knobs);
  const { duplicates = 0, delayMs = 0, reorder = false, drop = new Set<string>() } = knobs;

  async function deliver(event: ClaimReleased): Promise<Delivery> {
    if (delayMs > 0) await sleep(delayMs);
    return { claimId: event.claimId, outcome: await starter.start(event) };
  }

  return {
    async publish(events) {
      const ordered = reorder ? events.toReversed() : events;
      const deliveries: Delivery[] = [];
      for (const event of ordered) {
        if (drop.has(event.claimId)) {
          deliveries.push({ claimId: event.claimId, outcome: 'dropped' });
          continue;
        }
        for (let copy = 0; copy <= duplicates; copy += 1) {
          deliveries.push(await deliver(event));
        }
      }
      return deliveries;
    },
    redeliver: deliver,
  };
}
