// A throwaway `solana-test-validator`: free ports, its own ledger and home, never a real cluster.
import { spawn, type ChildProcess } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createSolanaRpc, type Address } from '@solana/kit';

const PROGRAM_BINARY = fileURLToPath(
  new URL('../../../../target/deploy/allowance_vault.so', import.meta.url),
);
const PORTS_NEEDED = 100;
const START_LIMIT_MS = 60_000;
const STOP_LIMIT_MS = 10_000;

function tcpFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function udpFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket('udp4');
    socket.once('error', () => resolve(false));
    socket.bind(port, '127.0.0.1', () => socket.close(() => resolve(true)));
  });
}

async function freePortBlock(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const base = 20_000 + Math.floor(Math.random() * 300) * PORTS_NEEDED;
    const ports = Array.from({ length: PORTS_NEEDED }, (_, offset) => base + offset);
    const free = await Promise.all(
      ports.map(async (port) => (await tcpFree(port)) && (await udpFree(port))),
    );
    if (free.every(Boolean)) return base;
  }
  throw new Error('no block of free ports found');
}

export interface LocalValidator {
  readonly url: string;
  stop(): Promise<void>;
}

async function waitUntilFinalizing(url: string, child: ChildProcess): Promise<void> {
  const rpc = createSolanaRpc(url);
  const deadline = Date.now() + START_LIMIT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`the validator exited with ${child.exitCode}`);
    const slot = await rpc
      .getSlot({ commitment: 'finalized' })
      .send()
      .catch(() => 0n);
    if (slot > 0n) return;
    await sleep(500);
  }
  throw new Error('the validator did not start in time');
}

/** Stops only the process started here. */
async function stopChild(child: ChildProcess): Promise<void> {
  // A process that never started has no id, and will never say that it exited.
  if (child.pid === undefined) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGINT');
  const forced = setTimeout(() => child.kill('SIGKILL'), STOP_LIMIT_MS);
  await exited;
  clearTimeout(forced);
}

/** Loads the built program at its own id, upgradeable by `upgradeAuthority`. */
export async function startValidator(
  programId: Address,
  upgradeAuthority: Address,
  extraArgs: ReadonlyArray<string> = [],
): Promise<LocalValidator> {
  if (!existsSync(PROGRAM_BINARY)) throw new Error(`run \`anchor build\`: no ${PROGRAM_BINARY}`);
  const home = await mkdtemp(join(tmpdir(), 'vault-validator-'));
  const base = await freePortBlock();
  const args = [
    // A config file that does not exist, and a mint of our own: the user's are never read.
    ['--config', join(home, 'config.yml')],
    ['--mint', upgradeAuthority],
    ['--ledger', join(home, 'ledger')],
    ['--bind-address', '127.0.0.1'],
    ['--rpc-port', `${base}`],
    ['--faucet-port', `${base + 2}`],
    ['--gossip-port', `${base + 3}`],
    ['--dynamic-port-range', `${base + 10}-${base + PORTS_NEEDED}`],
    ['--upgradeable-program', programId, PROGRAM_BINARY, upgradeAuthority],
  ].flat();
  const child = spawn('solana-test-validator', [...args, ...extraArgs, '--quiet'], {
    cwd: home,
    env: { ...process.env, HOME: home },
    stdio: 'ignore',
  });
  const killOnExit = () => child.kill('SIGKILL');
  process.once('exit', killOnExit);
  const stop = async () => {
    await stopChild(child);
    process.removeListener('exit', killOnExit);
    await rm(home, { recursive: true, force: true });
  };

  const url = `http://127.0.0.1:${base}`;
  try {
    await once(child, 'spawn');
    await waitUntilFinalizing(url, child);
  } catch (error) {
    const log = await readFile(join(home, 'ledger', 'validator.log'), 'utf8').catch(() => '');
    console.error(log.slice(-4000));
    await stop();
    throw error;
  }
  return { url, stop };
}
