// Histories recorded from the workflow code before chain mode. They must keep replaying: a claim
// started by the old code may still be running when the new code is deployed.
import { readdirSync, readFileSync } from 'node:fs';
import { bundleWorkflowCode, DefaultLogger, Worker, type WorkflowBundle } from '@temporalio/worker';
import { beforeAll, describe, expect, it } from 'vitest';
import { workflowsPath } from '../../src/infrastructure/temporal.js';

const fixtures = new URL('../fixtures/old-mode/', import.meta.url);
const recorded = readdirSync(fixtures).filter((name) => name.endsWith('.json'));
let bundle: WorkflowBundle;

beforeAll(async () => {
  bundle = await bundleWorkflowCode({ workflowsPath, logger: new DefaultLogger('ERROR') });
}, 120_000);

describe('old-mode histories', () => {
  it('has the recorded runs', () => {
    expect(recorded.toSorted()).toEqual([
      'held-lost-call-paid.json',
      'hold-expired.json',
      'partner-failed.json',
      'reversal-waited.json',
    ]);
  });

  it.each(recorded)('replays %s', { timeout: 60_000 }, async (name) => {
    const history: unknown = JSON.parse(readFileSync(new URL(name, fixtures), 'utf8'));
    await expect(
      Worker.runReplayHistory({ workflowBundle: bundle }, history),
    ).resolves.toBeUndefined();
  });
});
