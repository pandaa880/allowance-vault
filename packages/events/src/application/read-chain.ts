// The loop: every tracked allowance, one at a time, until told to stop.
import type { Address } from '@solana/kit';
import type { Difference } from '../domain/compare.js';
import { CursorLostError, NodeRefusedError } from '../domain/errors.js';
import { catchUp } from './catch-up.js';
import { checkCluster, checkNode } from './cluster.js';
import type { ReaderDeps } from './ports.js';
import { sweep } from './sweep.js';

export interface ReaderClock {
  /** Milliseconds from any fixed point. */
  now(): number;
  /** Returns early, without throwing, when `signal` aborts. */
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
}

export interface ReadChainSettings {
  readonly pollMs: number;
  readonly sweepEveryMs: number;
  readonly maxBackoffMs: number;
}

export const DEFAULT_SETTINGS: ReadChainSettings = {
  pollMs: 2_000,
  sweepEveryMs: 5 * 60_000,
  maxBackoffMs: 60_000,
};

/** What the operator has to see. */
export type Report =
  | { readonly kind: 'failed'; readonly allowance: Address | null; readonly error: unknown }
  | {
      readonly kind: 'untrusted';
      readonly allowance: Address;
      readonly differences: Difference[];
    };

export interface ReadChainDeps extends ReaderDeps {
  readonly settings: ReadChainSettings;
  readonly clock: ReaderClock;
  report(report: Report): void;
}

interface Watch {
  failures: number;
  retryAt: number;
  sweepAt: number;
  /** Set from a lost cursor until a sweep agrees again, so that only the first one hurries it. */
  cursorLost: boolean;
}

const backoff = ({ pollMs, maxBackoffMs }: ReadChainSettings, failures: number): number =>
  Math.min(maxBackoffMs, pollMs * 2 ** failures);

async function read(
  deps: ReadChainDeps,
  allowance: Address,
  watch: Watch,
  signal: AbortSignal,
): Promise<void> {
  if (deps.clock.now() < watch.sweepAt) {
    await catchUp(deps, allowance, signal);
    return;
  }
  const result = await sweep(deps, allowance, signal);
  if ('differences' in result && result.differences.length > 0) {
    deps.report({ kind: 'untrusted', allowance, differences: result.differences });
  }
  // After `changed` or `busy` the sweep is still due.
  if (result.outcome === 'changed' || result.outcome === 'busy') return;
  watch.sweepAt = deps.clock.now() + deps.settings.sweepEveryMs;
  if (result.outcome === 'trusted') watch.cursorLost = false;
}

/** A failing allowance waits longer each time, and the others are read as usual. */
async function visit(
  deps: ReadChainDeps,
  allowance: Address,
  watch: Watch,
  signal: AbortSignal,
): Promise<void> {
  if (deps.clock.now() < watch.retryAt) return;
  try {
    await read(deps, allowance, watch, signal);
    watch.failures = 0;
  } catch (error) {
    if (signal.aborted) return;
    watch.failures += 1;
    if (error instanceof CursorLostError && !watch.cursorLost) {
      watch.cursorLost = true;
      watch.sweepAt = 0;
    }
    watch.retryAt = deps.clock.now() + backoff(deps.settings, watch.failures);
    deps.report({ kind: 'failed', allowance, error });
  }
}

async function round(
  deps: ReadChainDeps,
  watches: Map<Address, Watch>,
  signal: AbortSignal,
): Promise<void> {
  // A node can be swapped behind its address while we run.
  await checkCluster(deps, signal);
  for (const { address } of await deps.store.allowances()) {
    if (signal.aborted) return;
    const watch = watches.get(address) ?? {
      failures: 0,
      retryAt: 0,
      sweepAt: 0,
      cursorLost: false,
    };
    watches.set(address, watch);
    await visit(deps, address, watch, signal);
  }
}

/**
 * Reads until `signal` aborts. It refuses to start on a node `checkNode` rejects, and stops if the
 * node later turns out to be of another cluster.
 */
export async function readChain(deps: ReadChainDeps, signal: AbortSignal): Promise<void> {
  try {
    await checkNode(deps, signal);
  } catch (error) {
    // Told to stop while checking: that is not a refusal.
    if (signal.aborted && !(error instanceof NodeRefusedError)) return;
    throw error;
  }
  const watches = new Map<Address, Watch>();
  let failures = 0;
  while (!signal.aborted) {
    try {
      await round(deps, watches, signal);
      failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof NodeRefusedError) throw error;
      failures += 1;
      deps.report({ kind: 'failed', allowance: null, error });
    }
    await deps.clock.sleep(backoff(deps.settings, failures), signal);
  }
}
