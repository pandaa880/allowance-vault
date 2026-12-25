import { describe, expect, it } from 'vitest';
import { closeAll, runWorker, together } from '../../src/application/supervise.js';

const stopped = (signal: AbortSignal) =>
  new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));

describe('the parts of the service', () => {
  it('stop together when one fails, and its error is the one thrown', async () => {
    let waited = false;
    const running = together(new AbortController().signal, [
      async (signal) => {
        await stopped(signal);
        waited = true;
        throw new Error('the second failure');
      },
      async () => Promise.reject(new Error('the first failure')),
    ]);

    await expect(running).rejects.toThrow('the first failure');
    expect(waited).toBe(true);
  });

  it('close every resource, newest first, also after one that fails', async () => {
    const closed: string[] = [];
    const failed: unknown[] = [];
    await closeAll(
      [
        async () => closed.push('pool'),
        async () => Promise.reject(new Error('busy')),
        async () => closed.push('server'),
      ],
      (error) => failed.push(error),
    );

    expect(closed).toEqual(['server', 'pool']);
    expect(failed).toHaveLength(1);
  });
});

/** A shutdown is refused by a worker that is not running, as Temporal`s does. */
function failing() {
  const gate = Promise.withResolvers<void>();
  return {
    gate,
    worker: {
      run: () => gate.promise,
      shutdown: () => {
        throw new Error('Not running');
      },
    },
  };
}

describe('the payout worker', () => {
  it('that fails surfaces its error, and leaves no listener that throws on the stop', async () => {
    const { gate, worker } = failing();
    const stop = new AbortController();
    const running = runWorker(worker, stop.signal);
    gate.reject(new Error('worker crashed'));

    await expect(running).rejects.toThrow('worker crashed');
    // A listener that threw would surface as an uncaught error and fail the run.
    stop.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('that fails while being stopped does not make the listener throw', async () => {
    const { gate, worker } = failing();
    const stop = new AbortController();
    const running = runWorker(worker, stop.signal);
    stop.abort();
    gate.reject(new Error('worker crashed'));

    await expect(running).rejects.toThrow('worker crashed');
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('that stops untold has failed', async () => {
    const worker = { run: async () => undefined, shutdown: () => undefined };
    await expect(runWorker(worker, new AbortController().signal)).rejects.toThrow(
      'the payout worker stopped',
    );
  });
});
