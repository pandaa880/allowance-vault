import { randomUUID } from 'node:crypto';
import type { Ledger } from '../../src/application/ledger.js';
import type { ClaimEvent } from '../../src/domain/claim-lifecycle.js';
import type { AdjustmentReason } from '../../src/domain/claims.js';
import { InvalidAmount, InvalidRequest, UnbalancedTransaction } from '../../src/domain/errors.js';

/**
 * The calls a random command sequence makes. One `Op` is one ledger call, generated without looking
 * at the state, so any order, repeat or omission can happen and a refusal is a normal outcome.
 */

/** Three claims over two periods (two claims share period 0); unequal, recognisable amounts. */
export const CLAIMS = [
  { amount: 123n, period: 0 },
  { amount: 77n, period: 0 },
  { amount: 45n, period: 1 },
] as const;
export const PERIODS = 2;

export type SimpleOp =
  | { readonly op: 'fund'; readonly period: number; readonly amount: bigint }
  | { readonly op: 'open' | 'reserve' | 'settle' | 'release'; readonly claim: number }
  | { readonly op: 'reconcile'; readonly claim: number }
  | { readonly op: 'event'; readonly claim: number; readonly event: ClaimEvent }
  | {
      readonly op: 'reverse';
      readonly claim: number;
      readonly current: number;
      readonly payout: number;
      readonly reason: AdjustmentReason;
    }
  | {
      readonly op: 'fxAdjust';
      readonly claim: number;
      readonly payout: number;
      readonly amount: bigint;
    }
  | {
      readonly op: 'terms' | 'quote';
      readonly claim: number;
      readonly id: number;
      readonly rate: bigint;
    }
  | { readonly op: 'rate'; readonly claim: number; readonly id: number; readonly rate: bigint }
  | { readonly op: 'duplicate' | 'conflict'; readonly back: number };

export type Op =
  | SimpleOp
  | { readonly op: 'concurrent'; readonly first: SimpleOp; readonly second: SimpleOp };

/** `applied` wrote rows; `noop` is a replay or an absorbed event; `refused` wrote nothing. */
export type Outcome = 'applied' | 'noop' | 'refused';

/** A call with its arguments bound, so it can be replayed exactly, or with another body. */
export interface Call {
  readonly name: string;
  readonly run: () => Promise<Outcome>;
  /** The same identity (idempotency key, payout id, quote id) with another body. */
  readonly conflict?: (() => Promise<Outcome>) | undefined;
  /** False when the ledger kept no record of the conflicting field, so it may replay. */
  readonly conflictDetectable?: ((rows: ReadonlySet<string>) => boolean) | undefined;
}

/** A call once made: `recorded` is true when the ledger accepted it, so a repeat must replay. */
export interface Past {
  readonly call: Call;
  recorded: boolean;
  /** Told when this call (first time or repeated) is the one that wrote rows. */
  readonly onApplied: () => void;
}

export interface World {
  readonly ledger: Ledger;
  readonly scopes: readonly string[];
  readonly claimIds: readonly string[];
  readonly keyPrefix: string;
  readonly history: Past[];
  nextKey: () => string;
}

export function newWorld(ledger: Ledger): World {
  const run = randomUUID();
  let keys = 0;
  return {
    ledger,
    scopes: Array.from({ length: PERIODS }, (_, i) => `period-${run}-${i}`),
    claimIds: CLAIMS.map(() => randomUUID()),
    keyPrefix: `${run}:`,
    history: [],
    nextKey: () => `${run}:${keys++}`,
  };
}

interface Result {
  readonly ok: boolean;
  readonly value?: { readonly status?: unknown; readonly changed?: boolean };
}

/** Malformed requests throw and write nothing; anything else thrown fails the property. */
async function outcomeOf(work: () => Promise<Result>): Promise<Outcome> {
  try {
    const result = await work();
    if (!result.ok) return 'refused';
    const { status, changed } = result.value ?? {};
    return status === 'replayed' || changed === false ? 'noop' : 'applied';
  } catch (error) {
    if (
      error instanceof InvalidRequest ||
      error instanceof InvalidAmount ||
      error instanceof UnbalancedTransaction
    ) {
      return 'refused';
    }
    throw error;
  }
}

const at = <T>(list: readonly T[], i: number): T => {
  const item = list[i];
  if (item === undefined) throw new Error(`no item ${i}`);
  return item;
};

const call = (
  name: string,
  work: () => Promise<Result>,
  conflict?: () => Promise<Result>,
): Call => ({
  name,
  run: () => outcomeOf(work),
  conflict: conflict && (() => outcomeOf(conflict)),
});

function fundCall(w: World, period: number, amount: bigint): Call {
  const cmd = {
    idempotencyKey: w.nextKey(),
    scope: at(w.scopes, period),
    currency: 'USDC' as const,
    amount,
  };
  return call(
    'fund',
    () => w.ledger.fundAllowance(cmd),
    () => w.ledger.fundAllowance({ ...cmd, amount: amount + 1n }),
  );
}

function postingCall(w: World, op: 'reserve' | 'settle' | 'release', claim: number): Call {
  const { amount, period } = at(CLAIMS, claim);
  const cmd = {
    idempotencyKey: w.nextKey(),
    claimId: at(w.claimIds, claim),
    scope: at(w.scopes, period),
    currency: 'USDC' as const,
    amount,
  };
  const post = (kind: typeof op) => {
    if (kind === 'reserve') return w.ledger.reserveClaim(cmd);
    return kind === 'settle' ? w.ledger.settleClaim(cmd) : w.ledger.releaseClaim(cmd);
  };
  // The key reused for the other exit of the same claim: same amount and scope, other entries.
  const other = op === 'settle' ? 'release' : 'settle';
  return call(
    op,
    () => post(op),
    () => post(other),
  );
}

function reverseCall(w: World, op: Extract<SimpleOp, { op: 'reverse' }>): Call {
  const cmd = {
    claimId: at(w.claimIds, op.claim),
    partnerPayoutId: `payout-${op.payout}`,
    currentScope: at(w.scopes, op.current),
    adjustmentReason: op.reason,
  };
  const reversal = call(
    'reverse',
    () => w.ledger.reverseClaim(cmd),
    () =>
      w.ledger.reverseClaim({
        ...cmd,
        adjustmentReason: op.reason === 'other' ? 'bank_return' : 'other',
      }),
  );
  // The reason is stored only in a post-settlement adjustment row, not for a live reversal.
  const conflictDetectable = (rows: ReadonlySet<string>): boolean =>
    [...rows].some(
      (row) =>
        row.startsWith('post_settlement_adjustments ') &&
        row.includes(cmd.claimId) &&
        row.includes(`"${cmd.partnerPayoutId}"`),
    );
  return { ...reversal, conflictDetectable };
}

function fxAdjustCall(w: World, op: Extract<SimpleOp, { op: 'fxAdjust' }>): Call {
  const cmd = {
    claimId: at(w.claimIds, op.claim),
    partnerPayoutId: `payout-${op.payout}`,
    amount: op.amount,
  };
  return call(
    'fxAdjust',
    () => w.ledger.recordFxAdjustment(cmd),
    () => w.ledger.recordFxAdjustment({ ...cmd, amount: cmd.amount + 1n }),
  );
}

function fxRecordCall(w: World, op: Extract<SimpleOp, { op: 'terms' | 'quote' | 'rate' }>): Call {
  const claimId = at(w.claimIds, op.claim);
  if (op.op === 'terms') {
    const terms = { policyId: 'policy', policyVersion: 1, bandBps: 100, holdTtlMs: 60_000 };
    const record = (rate: bigint) =>
      w.ledger.recordFxTerms({ claimId, terms, ratePaisePerUsdc: rate });
    return call(
      'terms',
      () => record(op.rate),
      () => record(op.rate + 1n),
    );
  }
  if (op.op === 'rate') {
    const idempotencyKey = `confirm-${op.id}`;
    const record = (rate: bigint) =>
      w.ledger.recordConfirmedRate({ claimId, idempotencyKey, ratePaisePerUsdc: rate });
    return call(
      'rate',
      () => record(op.rate),
      () => record(op.rate + 1n),
    );
  }
  const quoteId = `quote-${claimId}-${op.id}`;
  const bind = (rate: bigint) =>
    w.ledger.bindQuote({
      claimId,
      quote: { quoteId, ratePaisePerUsdc: rate, targetPaise: 1_000n, createdAt: 1, expiresAt: 2 },
    });
  return call(
    'quote',
    () => bind(op.rate),
    () => bind(op.rate + 1n),
  );
}

function eventCall(w: World, name: string, claim: number, event: ClaimEvent): Call {
  return call(name, () => w.ledger.applyClaimEvent(at(w.claimIds, claim), event));
}

/** A new call (fresh idempotency key) for one op that is not a repeat of an earlier one. */
export function freshCall(w: World, op: Exclude<SimpleOp, { back: number }>): Call {
  switch (op.op) {
    case 'fund':
      return fundCall(w, op.period, op.amount);
    case 'open': {
      const { amount, period } = at(CLAIMS, op.claim);
      const record = {
        claimId: at(w.claimIds, op.claim),
        scope: at(w.scopes, period),
        currency: 'USDC',
        amount,
      };
      return call(
        'open',
        () => w.ledger.openClaim(record),
        () => w.ledger.openClaim({ ...record, amount: amount + 1n }),
      );
    }
    case 'reserve':
    case 'settle':
    case 'release':
      return postingCall(w, op.op, op.claim);
    case 'reconcile':
      return eventCall(w, 'reconcile', op.claim, { type: 'reconciled' });
    case 'event':
      return eventCall(w, `event:${op.event.type}`, op.claim, op.event);
    case 'reverse':
      return reverseCall(w, op);
    case 'fxAdjust':
      return fxAdjustCall(w, op);
    case 'terms':
    case 'quote':
    case 'rate':
      return fxRecordCall(w, op);
    default:
      throw new Error(`unknown op ${JSON.stringify(op satisfies never)}`);
  }
}
