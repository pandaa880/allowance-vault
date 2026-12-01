import { fileURLToPath } from 'node:url';
import type { ClaimReleased, ClaimStarter } from '@allowance-vault/events';
import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  type WorkflowClient,
} from '@temporalio/client';
import { Worker, type NativeConnection, type WorkflowBundleOption } from '@temporalio/worker';
import { createPayoutActivities, parsePayoutClaim } from '../application/activities.js';
import type { PayoutActivityDeps } from '../application/activities.js';
import { payoutWorkflow } from '../application/workflows.js';
import type { PayoutTiming } from '../domain/payout.js';

export const PAYOUT_TASK_QUEUE = 'payouts';

/** One workflow per claim: Temporal refuses a second start under the same id. */
export const payoutWorkflowId = (claimId: string): string => `payout-${claimId}`;

/** The workflow source the worker bundles for the sandbox. */
export const workflowsPath: string = fileURLToPath(
  new URL('../application/workflows.ts', import.meta.url),
);

export interface PayoutWorkerOptions extends PayoutActivityDeps {
  readonly connection: NativeConnection;
  readonly namespace?: string;
  readonly taskQueue?: string;
  /** A prebuilt bundle, as code or a file path; bundled from source when omitted. */
  readonly workflowBundle?: WorkflowBundleOption;
}

export function createPayoutWorker(options: PayoutWorkerOptions): Promise<Worker> {
  const { connection, namespace, taskQueue = PAYOUT_TASK_QUEUE, workflowBundle } = options;
  return Worker.create({
    connection,
    taskQueue,
    activities: createPayoutActivities(options),
    ...(namespace !== undefined ? { namespace } : {}),
    ...(workflowBundle ? { workflowBundle } : { workflowsPath }),
  });
}

export interface ClaimStarterOptions {
  readonly client: WorkflowClient;
  readonly taskQueue?: string;
  readonly timing?: Partial<PayoutTiming>;
}

/**
 * Starts `payout-<claimId>` for each `ClaimReleased`. The workflow id is the first dedupe layer
 * (ADR 0011): a duplicate event, during or after the payout, starts nothing. `REJECT_DUPLICATE`
 * keeps that true after the workflow has closed, even if it failed.
 */
export function createTemporalClaimStarter({
  client,
  taskQueue = PAYOUT_TASK_QUEUE,
  timing,
}: ClaimStarterOptions): ClaimStarter {
  return {
    async start(event: ClaimReleased) {
      const claim = parsePayoutClaim(event);
      try {
        await client.start(payoutWorkflow, {
          workflowId: payoutWorkflowId(claim.claimId),
          taskQueue,
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          args: [timing ? { claim, timing } : { claim }],
        });
        return 'started';
      } catch (error) {
        if (error instanceof WorkflowExecutionAlreadyStartedError) return 'duplicate';
        throw error;
      }
    },
  };
}
