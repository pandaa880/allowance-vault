import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { askModel } from '../../src/application/model-call.js';
import type { ModelInput, ModelPort } from '../../src/application/ports.js';

const input: ModelInput = { message: 'send Aarav money', amount: '1', members: [] };
const TIMEOUT_MS = 30;

/** A model that keeps the signal it was given. */
function probe(reply: ReturnType<ModelPort['ask']>) {
  const signals: AbortSignal[] = [];
  const model: ModelPort = {
    ask(_input, signal) {
      signals.push(signal);
      return reply;
    },
  };
  return { model, signals };
}

describe('the signal passed to the model', () => {
  it('S8 is aborted by a timeout', async () => {
    const { model, signals } = probe(new Promise(() => {}));
    const call = await askModel(model, input, TIMEOUT_MS);
    expect(call.attempts.map((a) => a.outcome)).toEqual(['failed']);
    expect(signals.map((s) => s.aborted)).toEqual([true]);
  });

  it('is not aborted by a normal reply, even after the timeout has passed', async () => {
    const response = JSON.stringify({
      intent: 'payout_request',
      recipient: 'a',
      risk: 'none',
      confidence: 'high',
    });
    const { model, signals } = probe(Promise.resolve({ modelId: 'm', response }));
    const call = await askModel(model, input, TIMEOUT_MS);
    expect(call.answer.ok).toBe(true);
    await delay(TIMEOUT_MS * 3);
    expect(signals.map((s) => s.aborted)).toEqual([false]);
  });
});
