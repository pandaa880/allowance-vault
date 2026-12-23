import type { PoolClient, QueryResult } from 'pg';

/**
 * A database failure with nothing from the row in it. Postgres puts values (message text, member
 * names) into `message`, `detail` and `where`, so only the code and the constraint name survive,
 * and the original error is not kept as `cause`.
 */
export class AgentDatabaseError extends Error {
  readonly code: string | undefined;
  readonly constraint: string | undefined;

  constructor(error: unknown) {
    const code = textField(error, 'code');
    super(`database error ${code ?? 'without a code'}`);
    this.name = 'AgentDatabaseError';
    this.code = code;
    this.constraint = textField(error, 'constraint');
  }
}

function textField(error: unknown, field: 'code' | 'constraint'): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value: unknown = Reflect.get(error, field);
  return typeof value === 'string' ? value : undefined;
}

export async function sanitised<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new AgentDatabaseError(error);
  }
}

export interface Database {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
}

/** The only way the store runs a statement. */
export const databaseOf = (client: PoolClient): Database => ({
  query: (text, values) => sanitised(() => client.query(text, values)),
});
