/** The demo's own SQL. Identifiers cannot be bound, so the name must come from the demo itself. */
export const createDemoDatabase = (name: string): string => `CREATE DATABASE ${name}`;
export const dropDemoDatabase = (name: string, force: boolean): string =>
  `DROP DATABASE ${name}${force ? ' WITH (FORCE)' : ''}`;
