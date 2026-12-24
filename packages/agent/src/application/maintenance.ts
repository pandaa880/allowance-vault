/** The timed upkeep: for every sender, close what ran out of time and retry failed starts. */
import { setTimeout as delay } from 'node:timers/promises';
import { describeFailure } from './failures.js';
import { resume } from './payout-starts.js';
import type { AgentServiceDeps } from './ports.js';
import { sweep } from './proposals.js';

export const MAINTENANCE_INTERVAL_MS = 60_000;

export interface MaintenanceReport {
  /** Senders whose upkeep failed, or one when the list of senders could not be read. */
  readonly failures: number;
}

async function maintain(deps: AgentServiceDeps, senderId: string): Promise<number> {
  const swept = await sweep(deps, senderId);
  const resumed = await resume(deps, senderId);
  if (!swept.ok || !resumed.ok) throw new Error('the sender id was refused');
  return resumed.value.failed.length;
}

/**
 * One tick. A sender's failure never stops the next one. Lines carry the sender id (its
 * pattern allows no line break) and error codes only: an error's message can quote a member's name or a parent's message.
 */
export async function runMaintenance(
  deps: AgentServiceDeps,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<MaintenanceReport> {
  let senderIds: readonly string[];
  try {
    senderIds = await deps.store.senderIds();
  } catch (error) {
    log(`maintenance: cannot list senders (${describeFailure(error)})`);
    return { failures: 1 };
  }
  let failures = 0;
  for (const senderId of senderIds) {
    // Whatever is left waits for the next tick, or the next worker.
    if (signal?.aborted) break;
    try {
      const unstarted = await maintain(deps, senderId);
      if (unstarted > 0) log(`maintenance: sender ${senderId}: ${unstarted} payout starts failed`);
    } catch (error) {
      failures += 1;
      log(`maintenance: sender ${senderId} failed (${describeFailure(error)})`);
    }
  }
  return { failures };
}

/**
 * Runs `tick` at once and then again `intervalMs` after it ENDS, so ticks cannot overlap.
 * Resolves once `signal` has aborted and the running tick has finished.
 */
export async function runEvery(
  tick: () => Promise<unknown>,
  intervalMs: number,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    await tick();
    // Rejects only because of the abort, which the loop condition reads.
    await delay(intervalMs, undefined, { signal }).catch(() => {});
  }
}
