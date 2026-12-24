/**
 * The spend limit. Every call reserves its worst case, at peak prices, before it is made, and the
 * total over all runs is on disk. Amounts are whole pico-dollars (1e-12 USD) as `bigint`.
 */
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { DeepSeekModel } from '../src/infrastructure/model/deepseek-request.js';

const PICO_PER_USD = 1_000_000_000_000n;
/** The approved cap over all runs. Nothing raises or resets it. */
export const TOTAL_CAP_PICO = 5n * PICO_PER_USD;
export const SPEND_FILE = '.spend.json';
export const LOCK_FILE = '.spend.lock';

/**
 * Pico-dollars per token, cache miss for input: USD per 1M tokens, times a million. Read
 * 2026-12-24, https://api-docs.deepseek.com/quick_start/pricing
 */
const PRICES: Record<DeepSeekModel, { input: bigint; output: bigint }> = {
  'deepseek-flash': { input: 300_000n, output: 1_200_000n },
  'deepseek-v4-pro': { input: 1_320_000n, output: 3_960_000n },
};

const sentRequest = z.object({ max_tokens: z.int().positive() });

export const costPico = (model: DeepSeekModel, inputTokens: bigint, outputTokens: bigint): bigint =>
  inputTokens * PRICES[model].input + outputTokens * PRICES[model].output;

/** A token is at least one byte, so the body's bytes are never fewer than its input tokens. */
export function worstCasePico(model: DeepSeekModel, body: string): bigint {
  const { max_tokens } = sentRequest.parse(JSON.parse(body));
  return costPico(model, BigInt(Buffer.byteLength(body, 'utf8')), BigInt(max_tokens));
}

/** Digits of USD to pico-dollars, more than zero and at most the cap; undefined otherwise. */
export function parseUsd(text: string): bigint | undefined {
  const match = /^([0-9]{1,3})(?:\.([0-9]{1,12}))?$/.exec(text);
  if (!match) return undefined;
  const [, whole = '', fraction = ''] = match;
  const pico = BigInt(whole) * PICO_PER_USD + BigInt(fraction.padEnd(12, '0'));
  return pico > 0n && pico <= TOTAL_CAP_PICO ? pico : undefined;
}

export function formatUsd(pico: bigint): string {
  const fraction = String(pico % PICO_PER_USD).padStart(12, '0');
  return `${pico / PICO_PER_USD}.${fraction.replace(/0+$/, '').padEnd(2, '0')}`;
}

/** Fixed words, safe to print. */
export class SpendRefused extends Error {
  constructor(why: string) {
    super(why);
    this.name = 'SpendRefused';
  }
}

const spendFile = z.strictObject({ reservedPicoUsd: z.string().regex(/^(0|[1-9][0-9]{0,17})$/) });

const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && 'code' in error && error.code === code;

/** Only a missing file is zero. */
function readTotal(path: string): bigint {
  try {
    const parsed = spendFile.parse(JSON.parse(readFileSync(path, 'utf8')));
    return BigInt(parsed.reservedPicoUsd);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return 0n;
    throw new SpendRefused(`the spend file is damaged or unreadable: ${path}`);
  }
}

function writeTotal(path: string, total: bigint): void {
  const temporary = `${path}.tmp`;
  const text = `${JSON.stringify({ reservedPicoUsd: String(total) })}\n`;
  writeFileSync(temporary, text, { flush: true });
  renameSync(temporary, path);
}

function takeLock(path: string): void {
  try {
    closeSync(openSync(path, 'wx'));
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
    throw new SpendRefused(`another run holds ${path}; if none is running, delete that file`);
  }
}

export interface Spend {
  /** Throws, and reserves nothing, when the cost would pass a limit. */
  reserve(cost: bigint): void;
  reservedThisRun(): bigint;
  reservedInAll(): bigint;
  release(): void;
}

/** Takes the lock. All file work is synchronous, so concurrent cases cannot interleave in it. */
export function openSpend(folder: string, runLimit: bigint): Spend {
  const path = join(folder, SPEND_FILE);
  const lock = join(folder, LOCK_FILE);
  takeLock(lock);
  const release = () => rmSync(lock, { force: true });
  try {
    readTotal(path);
  } catch (error) {
    release();
    throw error;
  }
  let run = 0n;
  return {
    reserve(cost) {
      const total = readTotal(path) + cost;
      if (run + cost > runLimit) throw new SpendRefused("this run's spend limit is reached");
      if (total > TOTAL_CAP_PICO) throw new SpendRefused('the spend cap over all runs is reached');
      writeTotal(path, total);
      run += cost;
    },
    reservedThisRun: () => run,
    reservedInAll: () => readTotal(path),
    release,
  };
}
