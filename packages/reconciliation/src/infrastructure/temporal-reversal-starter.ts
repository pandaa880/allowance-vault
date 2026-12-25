import {
  CHAIN_TASK_QUEUE,
  reversalWorkflowId,
  startReversalWorkflow,
  type ReversalStartInput,
} from '@allowance-vault/payout-workflow';
import type { WorkflowClient } from '@temporalio/client';
import type { ReversalStarter } from '../application/apply-actions.js';

export type ReversalStarterOptions = Pick<ReversalStartInput, 'taskQueue' | 'timing'> & {
  /** For a claim on chain: the queue whose worker can ask the chain. */
  readonly chainTaskQueue?: string;
};

/** Starts the reversal, and says whether one already there is still running or has finished. */
export function createTemporalReversalStarter(
  client: WorkflowClient,
  { chainTaskQueue = CHAIN_TASK_QUEUE, ...options }: ReversalStarterOptions = {},
): ReversalStarter {
  return async ({ claimAddress, ...input }) => {
    const onChain =
      claimAddress === undefined ? {} : { chain: { claimAddress }, taskQueue: chainTaskQueue };
    const started = await startReversalWorkflow(client, { ...input, ...options, ...onChain });
    if (started === 'started') return 'started';
    const { status } = await client.getHandle(reversalWorkflowId(input.payoutId)).describe();
    if (status.name === 'RUNNING') return 'running';
    if (status.name === 'COMPLETED') return 'completed';
    throw new Error(`reversal workflow is ${status.name}`);
  };
}
