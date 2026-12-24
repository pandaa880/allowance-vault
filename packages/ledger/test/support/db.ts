/**
 * Shared by the integration tests: where the throwaway test Postgres (docker compose) lives. An
 * address, because connecting to `localhost` by name sometimes stalled for 5 s, a whole test timeout.
 */
export const databaseUrl: string =
  process.env['DATABASE_URL'] ?? 'postgres://vault:vault@127.0.0.1:54329/vault_test';

/** The same server, another database (used to migrate from nothing). */
export const databaseUrlFor = (name: string): string => {
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
};
