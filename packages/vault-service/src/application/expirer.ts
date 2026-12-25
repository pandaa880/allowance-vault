// Says on chain that a claim ran out of time (ADR 0018, part B, point 5). Anyone may send it, and
// the program accepts it once and only from the expiry on, so the worst a mistake costs is a fee.
import { claimsOf, type ClaimHistory } from '@allowance-vault/events/chain';
import type { Address } from '@solana/kit';
import { createFailureLog } from './failure-log.js';
import type { AllowanceEvents, Report } from './ports.js';

/** After the expiry, so that the cluster's clock has passed it too. */
export const EXPIRE_DELAY_MS = 5 * 60_000;

export type ExpireAnswer = 'expired' | 'too_early' | 'already_ended';

export interface ExpirerDeps {
  readonly store: AllowanceEvents;
  /** Throws when the node gave no usable answer. */
  readonly expire: (
    claim: { readonly allowance: Address; readonly address: Address },
    signal: AbortSignal | undefined,
  ) => Promise<ExpireAnswer>;
  /** Unix ms. */
  readonly now: () => number;
  readonly report: Report;
}

export interface Expirer {
  /** Begins an attempt for each claim that is due and has none under way. Does not wait for it. */
  pass(signal?: AbortSignal): Promise<void>;
  /** Resolves once no attempt is under way. */
  idle(): Promise<void>;
}

function isDue(claim: ClaimHistory, nowMs: number): boolean {
  if (claim.ending !== null || claim.releasedSlot !== null || claim.closed) return false;
  const { expiresAt } = claim.approved ?? claim.requested;
  return nowMs >= Number(expiresAt) * 1000 + EXPIRE_DELAY_MS;
}

export function createExpirer(deps: ExpirerDeps): Expirer {
  const underWay = new Map<Address, Promise<void>>();
  const failures = createFailureLog(deps.report);

  async function attempt(
    allowance: string,
    claim: string | null,
    signal: AbortSignal | undefined,
    work: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await work();
      failures.succeeded('expirer', allowance, claim);
    } catch (error) {
      // What the stop itself broke off is no failure.
      if (!signal?.aborted) failures.failed('expirer', allowance, claim, error);
    }
  }

  function begin(claim: ClaimHistory, signal: AbortSignal | undefined): void {
    if (underWay.has(claim.address)) return;
    const running = attempt(claim.allowance, claim.address, signal, () =>
      deps.expire(claim, signal),
    ).finally(() => underWay.delete(claim.address));
    underWay.set(claim.address, running);
  }

  return {
    async pass(signal) {
      for (const { address } of await deps.store.allowances()) {
        if (signal?.aborted) return;
        await attempt(address, null, signal, async () => {
          for (const claim of claimsOf(await deps.store.events(address))) {
            if (isDue(claim, deps.now())) begin(claim, signal);
          }
        });
      }
    },
    async idle() {
      await Promise.all(underWay.values());
    },
  };
}
