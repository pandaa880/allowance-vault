/** Where the throwaway test Postgres (docker compose) lives. */
export const databaseUrl: string =
  process.env['DATABASE_URL'] ?? 'postgres://vault:vault@127.0.0.1:54329/vault_test';

/** The same server, another database (used to migrate from nothing). */
export const databaseUrlFor = (name: string): string => {
  const url = new URL(databaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
};

/**
 * Throws unless `text` can only mean a Postgres on this machine. Parameters are refused because
 * `?host=` replaces the host in front of it.
 */
export function assertLocalDatabase(text: string): void {
  const { protocol, hostname, search } = new URL(text);
  const local =
    ['postgres:', 'postgresql:'].includes(protocol) &&
    ['127.0.0.1', 'localhost'].includes(hostname) &&
    search === '';
  if (!local) throw new Error('DATABASE_URL must point at this machine, without parameters');
}
