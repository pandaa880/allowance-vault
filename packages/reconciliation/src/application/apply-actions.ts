import type { Ledger } from '@allowance-vault/ledger';
import { planActions, type Action, type ActionResult } from '../domain/plan-actions.js';
import type { Report, ReportWindow } from '../domain/report.js';
import {
  runReconciliation,
  type ReconciliationDeps,
  type ReconciliationOptions,
} from './run-reconciliation.js';

/** Port: starts the workflow that books a reversal; `already` when one exists for the payout. */
export type ReversalStarter = (
  input: Omit<Extract<Action, { type: 'start_reversal' }>, 'type'>,
) => Promise<'started' | 'already'>;

/** Ports for acting. There is deliberately no way to post money from here. */
export interface ApplyDeps {
  readonly ledger: Pick<Ledger, 'applyClaimEvent'>;
  readonly startReversal: ReversalStarter;
}

async function settle(claimId: string, ledger: ApplyDeps['ledger']) {
  const applied = await ledger.applyClaimEvent(claimId, { type: 'reconciled' });
  if (!applied.ok) return { outcome: 'failed', failure: applied.error.kind } as const;
  return { outcome: applied.value.changed ? 'done' : 'already' } as const;
}

async function perform(action: Action, deps: ApplyDeps): Promise<ActionResult> {
  try {
    if (action.type === 'settle') {
      return { ...action, ...(await settle(action.claimId, deps.ledger)) };
    }
    const { claimId, payoutId, reason } = action;
    const started = await deps.startReversal({ claimId, payoutId, reason });
    return { ...action, outcome: started === 'started' ? 'done' : 'already' };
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
  { source, reader, now, ledgerWriter, startReversal }: ActingDeps,
  window: ReportWindow,
  { apply = false, ...options }: ReconciliationOptions & { readonly apply?: boolean } = {},
): Promise<Run> {
  const report = await runReconciliation({ source, ledger: reader, now }, window, options);
  const planned = planActions(report);
  if (!apply) return { report, actions: planned };
  const deps = { ledger: ledgerWriter, startReversal };
  return { report, actions: await applyActions(planned, deps) };
}
