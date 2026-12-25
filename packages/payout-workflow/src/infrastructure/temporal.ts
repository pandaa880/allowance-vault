import { fileURLToPath } from 'node:url';
import type { ClaimReleased, ClaimStarter } from '@allowance-vault/events';
import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  type WorkflowClient,
} from '@temporalio/client';
import { Worker, type NativeConnection, type WorkflowBundleOption } from '@temporalio/worker';
import {
  createPayoutActivities,
  createReversalActivities,
  type PayoutActivityDeps,
  type ReversalActivityDeps,
} from '../application/activities.js';
import { parsePayoutClaim, parseRate } from '../application/payout-claim.js';
import {
  payoutWorkflow,
  reversalWorkflow,
  type ReversalWorkflowInput,
} from '../application/workflows.js';
import { quotePolicyProblem } from '../domain/fx.js';
import { resolveTiming, type PayoutClaim, type PayoutTiming } from '../domain/payout.js';

export const PAYOUT_TASK_QUEUE = 'payouts';

/**
 * The queue of claims on chain, served by the vault service. A worker on the default queue may have
 * no chain ports, and would fail a claim on chain for good.
 */
export const CHAIN_TASK_QUEUE = 'chain-payouts';

/** One workflow per claim: Temporal refuses a second start under the same id. */
export const payoutWorkflowId = (claimId: string): string => `payout-${claimId}`;

/** One reversal workflow per payout id: duplicate `payout.reversed` webhooks map to one workflow. */
export const reversalWorkflowId = (payoutId: string): string => `reversal-${payoutId}`;

export interface ReversalStartInput extends ReversalWorkflowInput {
  readonly taskQueue?: string;
}

/**
 * Starts `reversal-<payoutId>`, the one way a reversal is started (webhook and reconciliation).
 * `already` when it is running or has finished; a failed one may be started again.
 */
export async function startReversalWorkflow(
  client: WorkflowClient,
  { taskQueue = PAYOUT_TASK_QUEUE, ...input }: ReversalStartInput,
): Promise<'started' | 'already'> {
  try {
    await client.start(reversalWorkflow, {
      workflowId: reversalWorkflowId(input.payoutId),
      taskQueue,
      workflowIdReusePolicy: WorkflowIdReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
      args: [input],
    });
    return 'started';
  } catch (error) {
    if (error instanceof WorkflowExecutionAlreadyStartedError) return 'already';
    throw error;
  }
}

/** The workflow source the worker bundles for the sandbox. */
export const workflowsPath: string = fileURLToPath(
  new URL('../application/workflows.ts', import.meta.url),
);

export interface PayoutWorkerOptions extends PayoutActivityDeps, ReversalActivityDeps {
  readonly connection: NativeConnection;
  readonly namespace?: string;
  readonly taskQueue?: string;
  /** A prebuilt bundle, as code or a file path; bundled from source when omitted. */
  readonly workflowBundle?: WorkflowBundleOption;
}

/** Rejects a bad quote policy here, not on the first claim that tries to record it. */
export async function createPayoutWorker(options: PayoutWorkerOptions): Promise<Worker> {
  const { connection, namespace, taskQueue = PAYOUT_TASK_QUEUE, workflowBundle } = options;
  const problem = options.quotePolicy ? quotePolicyProblem(options.quotePolicy) : null;
  if (problem !== null) throw new RangeError(`invalid quote policy: ${problem}`);
  return Worker.create({
    connection,
    taskQueue,
    activities: { ...createPayoutActivities(options), ...createReversalActivities(options) },
    ...(namespace !== undefined ? { namespace } : {}),
    ...(workflowBundle ? { workflowBundle } : { workflowsPath }),
  });
}

export interface ClaimStarterOptions {
  readonly client: WorkflowClient;
  readonly taskQueue?: string;
  readonly timing?: Partial<PayoutTiming>;
  /** The rate the family confirmed for the claim: an integer string, paise per USDC. */
  readonly confirmedRateFor: (claim: PayoutClaim) => string | Promise<string>;
}

/**
 * Starts `payout-<claimId>` for each `ClaimReleased`. The workflow id is the first dedupe layer
 * (ADR 0011): a duplicate event, during or after the payout, starts nothing. `REJECT_DUPLICATE`
 * keeps that true after the workflow has closed, even if it failed, for as long as Temporal keeps
 * its history. After that the ledger is the backstop: the workflow reads the claim's status first.
 */
export function createTemporalClaimStarter({
  client,
  taskQueue = PAYOUT_TASK_QUEUE,
  timing,
  confirmedRateFor,
}: ClaimStarterOptions): ClaimStarter {
  const resolved = resolveTiming(timing);
  if (!resolved.ok) throw new RangeError(resolved.reason);
  return {
    async start(event: ClaimReleased) {
      const claim = parsePayoutClaim(event);
      const confirmedRatePaisePerUsdc = parseRate(await confirmedRateFor(claim));
      try {
        await client.start(payoutWorkflow, {
          workflowId: payoutWorkflowId(claim.claimId),
          taskQueue,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          args: [{ claim, confirmedRatePaisePerUsdc, ...(timing ? { timing } : {}) }],
        });
        return 'started';
      } catch (error) {
        if (error instanceof WorkflowExecutionAlreadyStartedError) return 'duplicate';
        throw error;
      }
    },
  };
}
