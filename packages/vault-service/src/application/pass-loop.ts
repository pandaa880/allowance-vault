// Runs the consumer and the expirer: after each reader round, and on a timer in case the reader
// says nothing.
import type { Consumer } from './consumer.js';
import type { Expirer } from './expirer.js';
import { createFailureLog, type Part } from './failure-log.js';
import type { Report } from './ports.js';

export interface PassLoop {
  wake(): void;
  /** Until `signal` aborts; then waits for what is under way. */
  run(signal: AbortSignal): Promise<void>;
}

export interface PassLoopDeps {
  readonly consumer: Consumer;
  readonly expirer: Expirer;
  readonly everyMs: number;
  readonly report: Report;
}

const nothing = (): void => undefined;

export function createPassLoop({ consumer, expirer, everyMs, report }: PassLoopDeps): PassLoop {
  let woken = false;
  let resume = nothing;

  const pause = (signal: AbortSignal): Promise<void> => {
    if (woken || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, everyMs);
      signal.addEventListener('abort', done, { once: true });
      resume = done;
    });
  };

  const failures = createFailureLog(report);
  const attempt = async (part: Part, signal: AbortSignal, work: () => Promise<void>) => {
    try {
      await work();
      failures.succeeded(part, null, null);
    } catch (error) {
      if (!signal.aborted) failures.failed(part, null, null, error);
    }
  };

  return {
    wake() {
      woken = true;
      resume();
    },
    async run(signal) {
      while (!signal.aborted) {
        woken = false;
        await attempt('expirer', signal, () => expirer.pass(signal));
        await attempt('consumer', signal, () => consumer.pass(signal));
        await pause(signal);
      }
      await expirer.idle();
    },
  };
}
