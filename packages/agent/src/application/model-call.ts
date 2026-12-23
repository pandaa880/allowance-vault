import { setTimeout as delay } from 'node:timers/promises';
import { parseModelAnswer, type ModelResult } from '../domain/model-answer.js';
import type { ModelAttempt, ModelInput, ModelPort } from './ports.js';

export interface ModelCall {
  readonly answer: ModelResult;
  readonly attempts: readonly Omit<ModelAttempt, 'proposalId'>[];
}

const failure: ModelResult = { ok: false, error: { kind: 'ModelFailure' } };

export function parseResponse(response: string): ModelResult {
  try {
    return parseModelAnswer(JSON.parse(response));
  } catch {
    // The parse error quotes the response, so it is dropped here and never rethrown.
    return failure;
  }
}

/** Null for a throw or a timeout. The error is dropped: it may quote the message. */
async function askOnce(model: ModelPort, input: ModelInput, timeoutMs: number) {
  const timedOut = new AbortController();
  const answered = new AbortController();
  const timer = delay(timeoutMs, null, { signal: answered.signal }).then(() => {
    timedOut.abort();
    return null;
  });
  // Rejects when the answer wins and cancels the timer.
  timer.catch(() => null);
  try {
    return await Promise.race([model.ask(input, timedOut.signal), timer]);
  } catch {
    return null;
  } finally {
    answered.abort();
  }
}

/**
 * One attempt, and one more only for a complete but invalid answer. A refusal, a cut-off answer,
 * an error or a timeout is not asked again.
 */
export async function askModel(
  model: ModelPort,
  input: ModelInput,
  timeoutMs: number,
): Promise<ModelCall> {
  const attempts: Omit<ModelAttempt, 'proposalId'>[] = [];
  for (const attempt of [1, 2]) {
    const reply = await askOnce(model, input, timeoutMs);
    const modelId = reply?.modelId ?? 'unknown';
    const response = reply?.response ?? null;
    if (response === null) {
      attempts.push({ attempt, modelId, outcome: 'failed', response });
      break;
    }
    const answer = parseResponse(response);
    attempts.push({ attempt, modelId, outcome: answer.ok ? 'valid' : 'invalid', response });
    if (answer.ok) return { answer, attempts };
  }
  return { answer: failure, attempts };
}
