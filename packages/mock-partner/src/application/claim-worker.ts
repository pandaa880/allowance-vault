// Takes each accepted claim on, one step at a time (ADR 0018). Every step is decided afresh from
// the payout and the finalized claim, so a lost answer or a timeout needs no path of its own.
import type { Clock } from '@allowance-vault/client';
import type { TransactionSigner } from '@solana/kit';
import { claimInstruction } from './claim-instructions.js';
import type {
  ClaimPayout,
  ClaimRecord,
  ClaimSender,
  FinalizedAccounts,
  PayoutEventSink,
  PayoutStore,
} from './ports.js';
import { isSettled, nextStep, type ObservedClaim } from '../domain/next-step.js';
import type { NewPayoutOutcome, Payout, PayoutStatus } from '../domain/payout.js';
import { decodeClaim, isClosed } from '../domain/vault-accounts.js';

export interface ClaimWorkerDeps {
  readonly store: PayoutStore;
  readonly accounts: FinalizedAccounts;
  readonly sender: ClaimSender;
  readonly attester: TransactionSigner;
  /** How paying INR ends; `pending` leaves the payout unpaid. */
  readonly outcome: NewPayoutOutcome;
  readonly events?: PayoutEventSink | undefined;
  /** Waiting times only. */
  readonly clock: Clock;
  /** Unix ms, for what is recorded. */
  readonly now: () => number;
  /** Between two rounds of `run`, and the first wait after a failed step. */
  readonly intervalMs: number;
  readonly maxWaitMs: number;
  readonly onError: (context: string, error: unknown) => void;
}

export interface ClaimWorker {
  /** Takes every unfinished payout one step. A payout already in a step is left alone. */
  tick(signal?: AbortSignal): Promise<void>;
  /** Ticks until the signal aborts, then waits for the steps under way. */
  run(signal: AbortSignal): Promise<void>;
}

/** What the worker remembers about one payout; losing it costs only calls. */
interface Progress {
  readonly status: PayoutStatus;
  failures: number;
  notBefore: number;
  minSlot: bigint;
  settled: boolean;
}

/** A change of status, a reversal above all, starts the waiting afresh. */
function progressFor(known: Progress | undefined, { payout, record }: ClaimPayout): Progress {
  if (known?.status === payout.status) return known;
  const minSlot = known?.minSlot ?? record.slot;
  return { status: payout.status, failures: 0, notBefore: 0, minSlot, settled: false };
}

function waitLonger(deps: ClaimWorkerDeps, progress: Progress): void {
  const wait = Math.min(deps.intervalMs * 2 ** progress.failures, deps.maxWaitMs);
  progress.failures += 1;
  progress.notBefore = deps.clock.now() + wait;
}

async function observe(
  deps: ClaimWorkerDeps,
  { claim }: ClaimRecord,
  minContextSlot: bigint,
  signal: AbortSignal | undefined,
): Promise<ObservedClaim> {
  const { accounts } = await deps.accounts.read([claim.claim], { minContextSlot }, signal);
  const found = accounts[0] ?? null;
  if (isClosed(found)) return 'closed';
  const decoded = decodeClaim(found);
  if (decoded === undefined) throw new Error('the claim account cannot be read');
  return decoded.state;
}

/** The store moves it from `pending` once, so only the winner tells anyone. */
async function settle(deps: ClaimWorkerDeps, id: string, status: 'paid' | 'failed'): Promise<void> {
  const payout = await deps.store.settlePayout(id, status, deps.now());
  if (payout) deps.events?.publish(payout);
}

async function step(
  deps: ClaimWorkerDeps,
  payout: Payout,
  record: ClaimRecord,
  progress: Progress,
  signal: AbortSignal | undefined,
): Promise<void> {
  const claim = await observe(deps, record, progress.minSlot, signal);
  const next = nextStep(payout.status, claim);
  if (next === 'nothing') {
    progress.settled = isSettled(payout.status, claim);
    // Not over, only not ready: asked less and less often.
    if (!progress.settled) waitLonger(deps, progress);
    // Either our refund landed unseen, or it can no longer be made. Only a person can tell.
    if (payout.status === 'reversed' && claim === 'closed') {
      deps.onError(
        payout.id,
        new Error('reversed, and its claim is closed: check on chain whether it was refunded'),
      );
    }
    return;
  }
  if (next === 'pay') {
    if (deps.outcome !== 'pending') await settle(deps, payout.id, deps.outcome);
    return;
  }
  if (next === 'fail') return settle(deps, payout.id, 'failed');
  const instruction = await claimInstruction(next, record.claim, payout.id, deps.attester);
  const sent = await deps.sender.send(instruction, signal);
  if (!sent.landed) throw new Error(`${next} did not land: ${sent.reason}`);
  progress.minSlot = sent.slot;
  progress.failures = 0;
  progress.notBefore = 0;
  // Nothing follows a refund, and the claim may be closed before we could read it again.
  if (next === 'refund') progress.settled = true;
}

export function createClaimWorker(deps: ClaimWorkerDeps): ClaimWorker {
  const known = new Map<string, Progress>();
  const busy = new Set<string>();

  async function advance({ payout, record }: ClaimPayout, signal?: AbortSignal): Promise<void> {
    const { id } = payout;
    if (busy.has(id)) return;
    const progress = progressFor(known.get(id), { payout, record });
    known.set(id, progress);
    if (progress.settled || deps.clock.now() < progress.notBefore) return;
    busy.add(id);
    try {
      await step(deps, payout, record, progress, signal);
    } catch (error) {
      waitLonger(deps, progress);
      deps.onError(id, error);
    } finally {
      busy.delete(id);
    }
  }

  async function tick(signal?: AbortSignal): Promise<void> {
    const entries = await deps.store.listClaimPayouts();
    await Promise.all(entries.map((entry) => advance(entry, signal)));
  }

  return {
    tick,
    async run(signal) {
      const rounds = new Set<Promise<void>>();
      try {
        while (!signal.aborted) {
          // Not awaited: one slow payout must not hold up the next round for the others.
          const round: Promise<void> = tick(signal)
            .catch((error: unknown) => deps.onError('claim worker', error))
            .finally(() => rounds.delete(round));
          rounds.add(round);
          await deps.clock.sleep(deps.intervalMs, signal);
        }
      } finally {
        await Promise.all(rounds);
      }
    },
  };
}
