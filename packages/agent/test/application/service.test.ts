import { describe, expect, it } from 'vitest';
import type { AgentServiceDeps } from '../../src/application/ports.js';
import { createAgentService } from '../../src/application/service.js';

const unused = () => Promise.reject(new Error('creating the service calls nothing'));
const deps: AgentServiceDeps = {
  store: { senderIds: unused, withSenderLock: unused },
  ledger: { periodFacts: unused, claimTimes: unused },
  model: { ask: unused },
  starter: { start: unused },
};
const withTimeout = (modelTimeoutMs: number | undefined) =>
  createAgentService({ ...deps, modelTimeoutMs });

describe('createAgentService', () => {
  it.each([undefined, 1, 20_000, 60_000])('takes a model timeout of %s', (ms) => {
    expect(() => withTimeout(ms)).not.toThrow();
  });

  it.each([0, -1, 1.5, 60_001, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses a model timeout of %s',
    (ms) => {
      expect(() => withTimeout(ms)).toThrow(RangeError);
    },
  );
});
