// Running the parts of the service together, and closing what they used.
import { WorkerStoppedError } from './errors.js';

export type Part = (signal: AbortSignal) => Promise<void>;

/** Runs every part; one that fails stops the others, and its error is the one thrown. */
export async function together(signal: AbortSignal, parts: ReadonlyArray<Part>): Promise<void> {
  const failure = new AbortController();
  const stop = AbortSignal.any([signal, failure.signal]);
  const errors: unknown[] = [];
  await Promise.all(
    parts.map(async (part) => {
      try {
        await part(stop);
      } catch (error) {
        errors.push(error);
        failure.abort();
      }
    }),
  );
  if (errors.length > 0) throw errors[0];
}

/** Newest first. A close that fails does not keep the others open. */
export async function closeAll(
  resources: ReadonlyArray<() => Promise<unknown>>,
  onError: (error: unknown) => void,
): Promise<void> {
  for (const close of resources.toReversed()) {
    try {
      await close();
    } catch (error) {
      onError(error);
    }
  }
}

export interface RunningWorker {
  run(): Promise<void>;
  shutdown(): void;
}

export async function runWorker(worker: RunningWorker, signal: AbortSignal): Promise<void> {
  const running = worker.run();
  const stop = () => {
    try {
      worker.shutdown();
    } catch {
      // It is already stopping or has failed; `run` says why.
    }
  };
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  try {
    await running;
  } finally {
    signal.removeEventListener('abort', stop);
  }
  if (!signal.aborted) throw new WorkerStoppedError();
}
