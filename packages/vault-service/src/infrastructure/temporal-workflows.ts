// The payout workflows, as the consumer sees them.
import {
  payoutWorkflow,
  payoutWorkflowId,
  type PayoutTiming,
} from '@allowance-vault/payout-workflow';
import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
  type WorkflowClient,
} from '@temporalio/client';
import type { PayoutWorkflows } from '../application/ports.js';

/**
 * The service's own queue. A worker on the workflow package's default queue may have no chain
 * ports, and would fail a claim on chain for good.
 */
export const CHAIN_TASK_QUEUE = 'chain-payouts';

export interface WorkflowsOptions {
  readonly client: WorkflowClient;
  readonly taskQueue?: string | undefined;
  readonly timing?: Partial<PayoutTiming> | undefined;
}

export function createPayoutWorkflows(options: WorkflowsOptions): PayoutWorkflows {
  const { client, taskQueue = CHAIN_TASK_QUEUE, timing } = options;
  return {
    async state(claimId) {
      try {
        const { status } = await client.getHandle(payoutWorkflowId(claimId)).describe();
        return status.name === 'RUNNING' ? 'running' : 'closed';
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return 'none';
        throw error;
      }
    },
    async start(input) {
      try {
        await client.start(payoutWorkflow, {
          workflowId: payoutWorkflowId(input.claim.claimId),
          taskQueue,
          // Never twice, not even after a failed run: that one stopped for a person.
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          args: [timing ? { ...input, timing } : input],
        });
        return 'started';
      } catch (error) {
        if (error instanceof WorkflowExecutionAlreadyStartedError) return 'already';
        throw error;
      }
    },
  };
}
