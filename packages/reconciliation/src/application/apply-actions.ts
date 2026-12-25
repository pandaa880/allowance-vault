import type { Ledger, LedgerReader } from '@allowance-vault/ledger';
import { planActions, type Action, type ActionResult } from '../domain/plan-actions.js';
import type { Report, ReportWindow } from '../domain/report.js';
import {
  gatherReconciliation,
  type ReconciliationDeps,
  type ReconciliationOptions,
} from './run-reconciliation.js';

type Reversal = Omit<Extract<Action, { type: 'start_reversal' }>, 'type'>;

/**
 * Port: starts the workflow that books a reversal. `running` or `completed` when the payout already
 * has one. With `claimAddress` the workflow books only once the chain shows the refund.
 */
export type ReversalStarter = (input: Reversal) => Promise<'started' | 'running' | 'completed'>;

/** Ports for acting. There is deliberately no way to post money from here. */
export interface ApplyDeps {
  readonly ledger: Pick<Ledger, 'applyClaimEvent'>;
  readonly reader: LedgerReader;
  readonly startReversal: ReversalStarter;
}

async function settle(claimId: string, ledger: ApplyDeps['ledger']) {
  const applied = await ledger.applyClaimEvent(claimId, { type: 'reconciled' });
  if (!applied.ok) return { outcome: 'failed', failure: applied.error.kind } as const;
  return { outcome: applied.value.changed ? 'done' : 'already' } as const;
}

async function hasRefund({ claimId, payoutId }: Reversal, reader: LedgerReader): Promise<boolean> {
  // An empty booking window: only the claim asked for is read.
  const claims = await reader.claimFacts({ claimIds: [claimId], bookedFrom: 0, bookedTo: 0 });
  return claims.some((claim) => claim.refunds.some((refund) => refund.payoutId === payoutId));
}

async function reverse(input: Reversal, { reader, startReversal }: ApplyDeps) {
  const state = await startReversal(input);
  if (state === 'started') return { outcome: 'done' } as const;
  // Read after the workflow finished, so a refund it booked is there to see.
  if (state === 'running' || (await hasRefund(input, reader))) {
    return { outcome: 'already' } as const;
  }
  const failure = 'reversal workflow completed but no refund is booked';
  return { outcome: 'failed', failure } as const;
}

async function perform(action: Action, deps: ApplyDeps): Promise<ActionResult> {
  try {
    if (action.type === 'settle') {
      return { ...action, ...(await settle(action.claimId, deps.ledger)) };
    }
    const { claimId, payoutId, reason, claimAddress } = action;
    const input = {
      claimId,
      payoutId,
      reason,
      ...(claimAddress === undefined ? {} : { claimAddress }),
    };
    return { ...action, ...(await reverse(input, deps)) };
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error);
    return { ...action, outcome: 'failed', failure };
  }
}

/** One at a time, each on its own: a failure never stops the rest. */
export async function applyActions(
  actions: readonly Action[],
  deps: ApplyDeps,
): Promise<readonly ActionResult[]> {
  const results: ActionResult[] = [];
  for (const action of actions) results.push(await perform(action, deps));
  return results;
}

export interface ActingDeps extends Omit<ReconciliationDeps, 'ledger'> {
  readonly reader: ReconciliationDeps['ledger'];
  readonly ledgerWriter: ApplyDeps['ledger'];
  readonly startReversal: ReversalStarter;
}

export interface Run {
  readonly report: Report;
  /** Planned actions, or their results when the run applied them. */
  readonly actions: readonly (Action | ActionResult)[];
}

/** Reports, then acts only with `apply`. */
export async function reconcileAndAct(
  { source, reader, now, chain, ledgerWriter, startReversal }: ActingDeps,
  window: ReportWindow,
  { apply = false, ...options }: ReconciliationOptions & { readonly apply?: boolean } = {},
): Promise<Run> {
  const deps = { source, ledger: reader, now, chain };
  const { report, holds } = await gatherReconciliation(deps, window, options);
  const planned = planActions(report, holds);
  if (!apply) return { report, actions: planned };
  const acting = { ledger: ledgerWriter, reader, startReversal };
  return { report, actions: await applyActions(planned, acting) };
}
