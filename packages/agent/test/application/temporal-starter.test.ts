import { Connection, WorkflowClient } from '@temporalio/client';
import { describe, expect, it } from 'vitest';
import { createTemporalPayoutStarter } from '../../src/infrastructure/temporal-starter.js';

// A lazy connection dials nothing: construction must not need a server.
const client = new WorkflowClient({ connection: Connection.lazy() });

describe('the Temporal payout starter', () => {
  it('refuses invalid timing when it is built, not on the first payout', () => {
    expect(() => createTemporalPayoutStarter({ client, timing: { submitTimeoutMs: -1 } })).toThrow(
      RangeError,
    );
  });
});
