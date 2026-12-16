import { InvalidRequest } from './errors.js';

export const QUOTE_SOURCE_CURRENCY = 'USDC';
export const QUOTE_TARGET_CURRENCY = 'INR';

const BPS_DENOMINATOR = 10_000n;
const USDC_BASE_UNITS = 1_000_000n;

export const DEFAULT_BASE_RATE_PAISE_PER_USDC = 8_512n;
export const DEFAULT_SPREAD_BPS = 50;
export const DEFAULT_QUOTE_TTL_MS = 60_000;
/** Also keeps `createdAt + ttl` a safe integer. */
export const MAX_QUOTE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_QUOTE_ID_LENGTH = 255;

/** All wire values are strings and times are unix ms; the rate is paise per 1 USDC. */
export interface Quote {
  readonly id: string;
  readonly sourceAmount: string;
  readonly sourceCurrency: string;
  readonly targetAmount: string;
  readonly targetCurrency: string;
  readonly ratePaisePerUsdc: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface FxConfig {
  readonly baseRatePaisePerUsdc: bigint;
  readonly spreadBps: number;
  readonly quoteTtlMs?: number;
}

export interface FxPolicy {
  readonly spreadBps: number;
  readonly quoteTtlMs: number;
}

function assertValidSpread(spreadBps: number): void {
  if (!Number.isInteger(spreadBps) || spreadBps < 0 || spreadBps >= 10_000) {
    throw new InvalidRequest('spreadBps must be an integer from 0 to 9999');
  }
}

/** A rate that floors to 0 paise per USDC would quote nothing for every amount. */
export function assertValidBaseRate(baseRatePaisePerUsdc: bigint, spreadBps: number): void {
  if (typeof baseRatePaisePerUsdc !== 'bigint' || baseRatePaisePerUsdc <= 0n) {
    throw new InvalidRequest('baseRatePaisePerUsdc must be a positive bigint');
  }
  if (quotedRate(baseRatePaisePerUsdc, spreadBps) < 1n) {
    throw new InvalidRequest(
      'baseRatePaisePerUsdc and spreadBps must give a quoted rate of at least 1',
    );
  }
}

/** Fills defaults and rejects values that would make a quote meaningless. */
export function resolveFx(fx: Partial<FxConfig> | undefined): FxPolicy & {
  readonly baseRatePaisePerUsdc: bigint;
} {
  const baseRatePaisePerUsdc = fx?.baseRatePaisePerUsdc ?? DEFAULT_BASE_RATE_PAISE_PER_USDC;
  const spreadBps = fx?.spreadBps ?? DEFAULT_SPREAD_BPS;
  const quoteTtlMs = fx?.quoteTtlMs ?? DEFAULT_QUOTE_TTL_MS;
  assertValidSpread(spreadBps);
  assertValidBaseRate(baseRatePaisePerUsdc, spreadBps);
  if (!Number.isSafeInteger(quoteTtlMs) || quoteTtlMs <= 0 || quoteTtlMs > MAX_QUOTE_TTL_MS) {
    throw new InvalidRequest(`quoteTtlMs must be an integer from 1 to ${MAX_QUOTE_TTL_MS}`);
  }
  return { baseRatePaisePerUsdc, spreadBps, quoteTtlMs };
}

/** Paise per 1 USDC after the spread; floor division, which favours the partner (ADR 0014). */
export function quotedRate(baseRatePaisePerUsdc: bigint, spreadBps: number): bigint {
  assertValidSpread(spreadBps);
  return (baseRatePaisePerUsdc * (BPS_DENOMINATOR - BigInt(spreadBps))) / BPS_DENOMINATOR;
}

/** Paise for a USDC base-unit amount; multiply before dividing, floor. */
export function targetPaise(sourceBaseUnits: bigint, ratePaisePerUsdc: bigint): bigint {
  return (sourceBaseUnits * ratePaisePerUsdc) / USDC_BASE_UNITS;
}

export function isExpired(quote: Quote, nowMs: number): boolean {
  return nowMs >= quote.expiresAt;
}
