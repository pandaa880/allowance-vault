import {
  reversalWorkflowId,
  startReversalWorkflow,
  type ReversalStartInput,
} from '@allowance-vault/payout-workflow';
import type { WorkflowClient } from '@temporalio/client';
import type { ReversalStarter } from '../application/apply-actions.js';

/** Starts the reversal, and says whether one already there is still running or has finished. */
export function createTemporalReversalStarter(
  client: WorkflowClient,
  options: Pick<ReversalStartInput, 'taskQueue' | 'timing'> = {},
): ReversalStarter {
  return async (input) => {
    const started = await startReversalWorkflow(client, { ...input, ...options });
    if (started === 'started') return 'started';
    const { status } = await client.getHandle(reversalWorkflowId(input.payoutId)).describe();
    if (status.name === 'RUNNING') return 'running';
    if (status.name === 'COMPLETED') return 'completed';
    throw new Error(`reversal workflow is ${status.name}`);
  };
}
