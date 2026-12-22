import { randomUUID } from 'node:crypto';
import { createDemoDatabase, dropDemoDatabase } from './demo-queries.js';

export interface DemoPool {
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
}

/** Runs `work` in a database of its own, dropped however the work or its pool fails. */
export async function withThrowawayDatabase<P extends DemoPool, T>(
  serverUrl: string,
  work: (pool: P) => Promise<T>,
  connect: (url: string) => P,
): Promise<T> {
  const name = `reconcile_demo_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  const admin = connect(serverUrl);
  try {
    await admin.query(createDemoDatabase(name));
    // A pool that did not close keeps its connections, so only then is the drop forced.
    let force = false;
    try {
      const pool = connect(url.href);
      try {
        return await work(pool);
      } finally {
        await pool.end().catch((error: unknown) => {
          force = true;
          throw error;
        });
      }
    } finally {
      await admin.query(dropDemoDatabase(name, force));
    }
  } finally {
    await admin.end();
  }
}
