// The environment of the two entries. A refusal names the variable and nothing of its value: a URL
// can carry a password or an API key, and a key file path is nobody's business either.
import { readFile } from 'node:fs/promises';
import {
  createKeyPairSignerFromBytes,
  isAddress,
  isSignature,
  type Address,
  type KeyPairSigner,
  type Signature,
} from '@solana/kit';

export class SettingsError extends Error {
  override readonly name = 'SettingsError';
  constructor(variable: string, problem: 'missing' | 'not usable') {
    super(`${variable} is ${problem}`);
  }
}

export type Environment = Readonly<Record<string, string | undefined>>;

type Parse<T> = (value: string) => T | undefined | Promise<T | undefined>;

async function read<T>(env: Environment, name: string, parse: Parse<T>): Promise<T> {
  const value = env[name];
  if (value === undefined || value === '') throw new SettingsError(name, 'missing');
  let parsed: T | undefined;
  try {
    parsed = await parse(value);
  } catch {
    // The reason is dropped: it may quote the value.
  }
  if (parsed === undefined) throw new SettingsError(name, 'not usable');
  return parsed;
}

const optional = <T>(env: Environment, name: string, parse: Parse<T>): Promise<T | undefined> =>
  env[name] === undefined || env[name] === '' ? Promise.resolve(undefined) : read(env, name, parse);

const url =
  (...protocols: string[]): Parse<string> =>
  (value) =>
    protocols.includes(new URL(value).protocol) ? value : undefined;
const http = url('http:', 'https:');
const address: Parse<Address> = (value) => (isAddress(value) ? value : undefined);
const signature: Parse<Signature> = (value) => (isSignature(value) ? value : undefined);
const namespace: Parse<string> = (value) => (/^[\w.-]+$/.test(value) ? value : undefined);

const port: Parse<number> = (value) => {
  const number = /^\d{1,5}$/.test(value) ? Number(value) : 0;
  return number >= 1 && number <= 65_535 ? number : undefined;
};

const MIN_SECRET_BYTES = 24;
const hostAndPort: Parse<string> = async (value) => {
  const number = /^[^\s/:]+:(\d{1,5})$/.exec(value)?.[1];
  return number !== undefined && (await port(number)) !== undefined ? value : undefined;
};

const LOOPBACK = /^(localhost|\[::1\]|127(\.\d{1,3}){3})$/;
/** Payee details travel to the partner: unencrypted only where they do not leave the machine. */
const partnerUrl: Parse<string> = (value) => {
  const { protocol, hostname } = new URL(value);
  const kept = protocol === 'https:' || (protocol === 'http:' && LOOPBACK.test(hostname));
  return kept ? value : undefined;
};

const webhookSecret: Parse<string> = (value) => {
  const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(value)?.[1] ?? '';
  return Buffer.from(encoded, 'base64').length >= MIN_SECRET_BYTES ? value : undefined;
};

const KEY_BYTES = 64;
const isByte = (byte: unknown): byte is number =>
  typeof byte === 'number' && Number.isInteger(byte) && byte >= 0 && byte < 256;

/** The CLI's format: 64 numbers. */
const keyFile: Parse<KeyPairSigner> = async (path) => {
  const bytes: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(bytes) || bytes.length !== KEY_BYTES || !bytes.every(isByte)) return undefined;
  return createKeyPairSignerFromBytes(Uint8Array.from(bytes));
};

export const databaseSettings = (env: Environment): Promise<string> =>
  read(env, 'DATABASE_URL', url('postgres:', 'postgresql:'));

/** What reading the chain needs, also to track an allowance. */
export interface ClusterSettings {
  readonly databaseUrl: string;
  readonly rpcUrl: string;
  readonly genesisHash: string;
  readonly usdcMint: Address;
}

export async function clusterSettings(env: Environment): Promise<ClusterSettings> {
  return {
    databaseUrl: await databaseSettings(env),
    rpcUrl: await read(env, 'RPC_URL', http),
    genesisHash: await read(env, 'GENESIS_HASH', address),
    usdcMint: await read(env, 'USDC_MINT', address),
  };
}

export interface ServiceSettings extends ClusterSettings {
  /** An old finalized transaction, for the reader's first start. */
  readonly oldTransaction?: Signature | undefined;
  readonly temporalAddress: string;
  readonly temporalNamespace: string;
  readonly partnerUrl: string;
  readonly partnerAttester: Address;
  readonly partnerSettlement: Address;
  /** Pays the fee of `expire_claim`, and nothing else. */
  readonly feePayer: KeyPairSigner;
  readonly webhookSecret: string;
  readonly webhookPort: number;
}

export async function serviceSettings(env: Environment): Promise<ServiceSettings> {
  return {
    ...(await clusterSettings(env)),
    oldTransaction: await optional(env, 'OLD_TRANSACTION', signature),
    temporalAddress: await read(env, 'TEMPORAL_ADDRESS', hostAndPort),
    temporalNamespace: await read(env, 'TEMPORAL_NAMESPACE', namespace),
    partnerUrl: await read(env, 'PARTNER_URL', partnerUrl),
    partnerAttester: await read(env, 'PARTNER_ATTESTER', address),
    partnerSettlement: await read(env, 'PARTNER_SETTLEMENT', address),
    feePayer: await read(env, 'FEE_PAYER_KEY_FILE', keyFile),
    webhookSecret: await read(env, 'MOCK_PARTNER_WEBHOOK_SECRET', webhookSecret),
    webhookPort: await read(env, 'WEBHOOK_PORT', port),
  };
}

export interface PartnerSettings {
  readonly rpcUrl: string;
  readonly usdcMint: Address;
  readonly settlement: Address;
  readonly attester: KeyPairSigner;
  readonly feePayer?: KeyPairSigner | undefined;
  readonly port: number;
  readonly webhookSecret: string;
  readonly webhookUrl: string;
}

export async function partnerSettings(env: Environment): Promise<PartnerSettings> {
  return {
    rpcUrl: await read(env, 'RPC_URL', http),
    usdcMint: await read(env, 'USDC_MINT', address),
    settlement: await read(env, 'PARTNER_SETTLEMENT', address),
    attester: await read(env, 'ATTESTER_KEY_FILE', keyFile),
    feePayer: await optional(env, 'PARTNER_FEE_PAYER_KEY_FILE', keyFile),
    port: await read(env, 'PARTNER_PORT', port),
    webhookSecret: await read(env, 'MOCK_PARTNER_WEBHOOK_SECRET', webhookSecret),
    webhookUrl: await read(env, 'WEBHOOK_URL', http),
  };
}
