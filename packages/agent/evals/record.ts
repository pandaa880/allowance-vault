/** Wraps the live adapter: reserves the cost, keeps each reply, and says when to stop the run. */
import type { ModelPort } from '../src/application/ports.js';
import { ModelRequestFailed } from '../src/infrastructure/model/deepseek-model.js';
import { requestBody, type DeepSeekModel } from '../src/infrastructure/model/deepseek-request.js';
import { keyOfBody, type Recording } from '../src/infrastructure/model/replay-model.js';
import { SpendRefused, worstCasePico, type Spend } from './spend.js';

/** A bad key, or no balance: no later call can succeed. */
const FATAL_STATUSES: ReadonlySet<number> = new Set([401, 402]);
const MAX_FAILURES_IN_A_ROW = 5;

export function createRecorder(
  live: ModelPort,
  model: DeepSeekModel,
  spend: Spend,
  interrupted: AbortSignal,
) {
  let stopReason: string | null = null;
  let failures = 0;
  const stop = (why: string) => {
    stopReason ??= why;
  };
  const stopped = (): string | null => (interrupted.aborted ? 'interrupted' : stopReason);

  function failed(error: unknown): void {
    failures += 1;
    const status = error instanceof ModelRequestFailed ? error.status : undefined;
    if (status !== undefined && FATAL_STATUSES.has(status)) stop(`status ${status}`);
    if (failures >= MAX_FAILURES_IN_A_ROW) stop(`${failures} failed calls in a row`);
  }

  function reserve(body: string): void {
    try {
      spend.reserve(worstCasePico(model, body));
    } catch (error) {
      stop(error instanceof SpendRefused ? error.message : 'the spend could not be recorded');
      throw error;
    }
  }

  /** `into` gets one recording per call, in the order of the calls. */
  const portFor = (into: Recording[]): ModelPort => ({
    async ask(input, signal) {
      if (stopped() !== null) throw new Error('the run is stopped');
      const body = requestBody(model, input);
      reserve(body);
      // What replay needs for a call that throws or times out: no answer.
      const key = keyOfBody(body);
      const at = into.push({ key, modelId: 'unknown', response: null }) - 1;
      try {
        const reply = await live.ask(input, AbortSignal.any([signal, interrupted]));
        // A reply after the timeout was not used, so it is not recorded either.
        if (!signal.aborted) {
          into[at] = { key, ...reply };
          failures = 0;
        }
        return reply;
      } catch (error) {
        failed(error);
        throw error;
      }
    },
  });

  return { portFor, stopped };
}
