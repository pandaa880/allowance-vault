/** The real entry processes, run by plain Node the way the package scripts run them. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPgPool } from '@allowance-vault/ledger';
import { afterAll, beforeAll } from 'vitest';
import { databaseUrl, databaseUrlFor } from './db.js';
import { admin } from './sql.js';

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/**
 * A database of this file's own: the worker looks after every sender it finds. Call it before
 * anything that opens a pool, so it is created first and dropped last.
 */
export function useOwnDatabase(): string {
  const name = `agent_process_${randomUUID().replaceAll('-', '')}`;
  const server = createPgPool(databaseUrl);
  beforeAll(async () => {
    await server.query(admin.createDatabase(name));
  });
  afterAll(async () => {
    await server.query(admin.dropDatabase(name));
    await server.end();
  });
  return databaseUrlFor(name);
}

function node(entry: string, args: readonly string[], env: Record<string, string>) {
  const resolver = path('../../../payout-workflow/test/support/ts-resolve.mjs');
  return spawn(
    process.execPath,
    [
      '--experimental-transform-types',
      '--disable-warning=ExperimentalWarning',
      '--import',
      pathToFileURL(resolver).href,
      path(`../../src/${entry}`),
      ...args,
    ],
    { env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

export async function runCli(args: readonly string[], env: Record<string, string>) {
  const child = node('main.ts', args, env);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  await once(child, 'close');
  return { code: child.exitCode, stdout, stderr };
}

/** Resolves once the worker prints `ready`. */
export async function startWorker(env: Record<string, string>) {
  const child = node('worker.ts', [], env);
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = once(child, 'exit');
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('ready')) resolve();
    });
    void exited.then(([code]) => reject(new Error(`worker exited early (${code}): ${stderr}`)));
  });
  return {
    stderr: () => stderr,
    /** SIGKILL: no shutdown and no cleanup, as in a crash. */
    async crash(): Promise<void> {
      child.kill('SIGKILL');
      await exited;
    },
    /** SIGTERM, then the exit code; null if it had to be killed. */
    async stop(withinMs = 10_000): Promise<number | null> {
      if (child.exitCode !== null) return child.exitCode;
      const force = setTimeout(() => child.kill('SIGKILL'), withinMs);
      child.kill('SIGTERM');
      await exited;
      clearTimeout(force);
      return child.exitCode;
    },
  };
}
