// A process that dies at its n-th step: a step is a call to the node or a statement to Postgres.
// From then on nothing it tries works, so it cannot tidy up after itself.
import type { Pool } from 'pg';
import type { DbPool } from '../../src/infrastructure/pg/pg-event-store.js';

export class CrashError extends Error {
  override readonly name = 'CrashError';
}

export function crashPoint(at: number) {
  let steps = 0;
  const step = (): void => {
    steps += 1;
    if (steps >= at) throw new CrashError(`died at step ${at}`);
  };
  const wrap = (pool: Pool): DbPool => ({
    async connect() {
      const client = await pool.connect();
      return {
        async query(text: string, values?: unknown[]) {
          step();
          return client.query(text, values);
        },
        on: (event: 'error', listener: (error: Error) => void) => client.on(event, listener),
        off: (event: 'error', listener: (error: Error) => void) => client.off(event, listener),
        // A dead process's connection is dropped, never returned to the pool.
        release: (error?: Error | boolean) => client.release(steps >= at ? true : error),
      };
    },
  });
  return { step, wrap };
}
