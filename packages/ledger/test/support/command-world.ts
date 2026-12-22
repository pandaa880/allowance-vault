import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { Ledger } from '../../src/application/ledger.js';
import type { ClaimEvent } from '../../src/domain/claim-lifecycle.js';
import type { AdjustmentReason } from '../../src/domain/claims.js';
import { InvalidRequest } from '../../src/domain/errors.js';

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
  /** What the ledger may apply at most once; absent for events, which carry no identity. */
  readonly identity?: string | undefined;
  /** What the call asks for under its identity: the same body replays, another is refused. */
  readonly body: string;
  /** The body `conflict` asks for. */
  readonly conflictBody?: string | undefined;
  /** The rows an applied call must write, given whether its claim was ever reconciled. */
  readonly required?: ((settled: boolean) => readonly string[]) | undefined;
  /** The signatures of the rows this call may write (see `signature` in command-checks). */
  readonly footprint: readonly string[];
  /** The one status row an applied event writes. */
  readonly transition?: string | undefined;
  /** Run once, when the identity is first applied. */
  readonly onApplied?: (() => void) | undefined;
  /** False when the ledger kept no record of the conflicting field, so it may replay. */
  readonly conflictDetectable?: ((rows: ReadonlySet<string>) => boolean) | undefined;
}

/** The one transaction a key may stand for. */
export interface ExpectedTxn {
  readonly kind: string;
  readonly claimId: string | null;
  readonly scope: string;
  readonly amount: bigint;
}

export interface World {
  readonly ledger: Ledger;
  readonly scopes: readonly string[];
  readonly claimIds: readonly string[];
  readonly history: Call[];
  /** By idempotency key, from the calls made (refunds and restores follow from the claim). */
  readonly expected: Map<string, ExpectedTxn>;
  /** Identities already applied, with the body each was applied with. */
  readonly applied: Map<string, string>;
  nextKey: () => string;
}

export function newWorld(ledger: Ledger): World {
  const run = randomUUID();
  let keys = 0;
  return {
    ledger,
    scopes: Array.from({ length: PERIODS }, (_, i) => `period-${run}-${i}`),
    claimIds: CLAIMS.map(() => randomUUID()),
    history: [],
    expected: new Map(),
    applied: new Map(),
    nextKey: () => `${run}:${keys++}`,
  };
}

interface Result {
  readonly ok: boolean;
  readonly value?: { readonly status?: unknown; readonly changed?: boolean };
}

/** Every generated request is well formed, so anything thrown fails the property. */
async function outcomeOf(work: () => Promise<Result>): Promise<Outcome> {
  const result = await work();
  if (!result.ok) return 'refused';
  const { status, changed } = result.value ?? {};
  return status === 'replayed' || changed === false ? 'noop' : 'applied';
}

const at = <T>(list: readonly T[], i: number): T => {
  const item = list[i];
  if (item === undefined) throw new Error(`no item ${i}`);
  return item;
};

type Extra = Pick<
  Call,
  'identity' | 'body' | 'conflictBody' | 'required' | 'footprint' | 'transition' | 'onApplied'
>;

const call = (
  name: string,
  extra: Extra,
  work: () => Promise<Result>,
  conflict?: () => Promise<Result>,
): Call => ({
  ...extra,
  name,
  run: () => outcomeOf(work),
  conflict: conflict && (() => outcomeOf(conflict)),
});

/** A call that posts one transaction under its own key. */
const posted = (key: string, scope: string, body: string, conflictBody: string): Extra => ({
  identity: key,
  body,
  conflictBody,
  footprint: [`key:${key}`, `txn:${key}`, `scope:${scope}`],
});

function fundCall(w: World, period: number, amount: bigint): Call {
  const cmd = {
    idempotencyKey: w.nextKey(),
    scope: at(w.scopes, period),
    currency: 'USDC' as const,
    amount,
  };
  w.expected.set(cmd.idempotencyKey, { kind: 'fund', claimId: null, scope: cmd.scope, amount });
  return call(
    'fund',
    posted(cmd.idempotencyKey, cmd.scope, `${amount}`, `${amount + 1n}`),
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
  const { claimId, scope } = cmd;
  w.expected.set(cmd.idempotencyKey, { kind: op, claimId, scope, amount });
  const post = (kind: typeof op) => {
    if (kind === 'reserve') return w.ledger.reserveClaim(cmd);
    return kind === 'settle' ? w.ledger.settleClaim(cmd) : w.ledger.releaseClaim(cmd);
  };
  // The key reused for the other exit of the same claim: same amount and scope, other entries.
  const other = op === 'settle' ? 'release' : 'settle';
  return call(
    op,
    posted(cmd.idempotencyKey, scope, op, other),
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
  const id = `${cmd.claimId}:${cmd.partnerPayoutId}`;
  const restores = op.current === at(CLAIMS, op.claim).period;
  const keys = restores ? [`refund:${id}`, `restore:${id}`] : [`refund:${id}`];
  const otherReason = op.reason === 'other' ? 'bank_return' : 'other';
  const reversal = call(
    'reverse',
    {
      identity: `reverse:${id}`,
      body: op.reason,
      conflictBody: otherReason,
      required: (settled) => [
        ...keys.flatMap((key) => [`key:${key}`, `txn:${key}`]),
        settled ? `adjustment:${id}` : `transition:${cmd.claimId}:partner_reversed`,
      ],
      footprint: [
        ...keys.flatMap((key) => [`key:${key}`, `txn:${key}`]),
        `transition:${cmd.claimId}:partner_reversed`,
        `adjustment:${id}`,
        `scope:${at(w.scopes, at(CLAIMS, op.claim).period)}`,
      ],
    },
    () => w.ledger.reverseClaim(cmd),
    () =>
      w.ledger.reverseClaim({
        ...cmd,
        adjustmentReason: otherReason,
      }),
  );
  // OPEN DECISION (no ADR yet): should a live reversal retried with another reason be refused?
  // Its reason is not stored, so today it replays; only a post-settlement adjustment keeps one.
  // The same decision covers a retry with another `currentScope`: it is not compared, so it replays
  // whatever the first call restored.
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
  const claim = at(CLAIMS, op.claim);
  const cmd = {
    claimId: at(w.claimIds, op.claim),
    partnerPayoutId: `payout-${op.payout}`,
    // Above the claim amount is a malformed request, which the generator does not make.
    amount: op.amount < claim.amount ? op.amount : claim.amount,
  };
  const key = `fx:${cmd.claimId}:${cmd.partnerPayoutId}`;
  const scope = at(w.scopes, claim.period);
  const expected = { kind: 'fx_adjustment', claimId: cmd.claimId, scope, amount: cmd.amount };
  // Stays well formed: the claim amount is the most a request may name.
  const otherAmount = cmd.amount === claim.amount ? cmd.amount - 1n : cmd.amount + 1n;
  return call(
    'fxAdjust',
    {
      ...posted(key, scope, `${cmd.amount}`, `${otherAmount}`),
      onApplied: () => w.expected.set(key, expected),
    },
    () => w.ledger.recordFxAdjustment(cmd),
    () => w.ledger.recordFxAdjustment({ ...cmd, amount: otherAmount }),
  );
}

/** A record with no posting: its identity is also the signature of the row it writes. */
const stored = (identity: string, value: bigint): Extra => ({
  identity,
  body: `${value}`,
  conflictBody: `${value + 1n}`,
  footprint: [identity],
});

function fxRecordCall(w: World, op: Extract<SimpleOp, { op: 'terms' | 'quote' | 'rate' }>): Call {
  const claimId = at(w.claimIds, op.claim);
  if (op.op === 'terms') {
    const terms = { policyId: 'policy', policyVersion: 1, bandBps: 100, holdTtlMs: 60_000 };
    const record = (rate: bigint) =>
      w.ledger.recordFxTerms({ claimId, terms, ratePaisePerUsdc: rate });
    return call(
      'terms',
      stored(`terms:${claimId}`, op.rate),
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
      stored(`rate:${claimId}:${idempotencyKey}`, op.rate),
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
    stored(`quote:${quoteId}`, op.rate),
    () => bind(op.rate),
    () => bind(op.rate + 1n),
  );
}

function eventCall(w: World, name: string, claim: number, event: ClaimEvent): Call {
  const claimId = at(w.claimIds, claim);
  const transition = `transition:${claimId}:${event.type}`;
  const apply = () => w.ledger.applyClaimEvent(claimId, event);
  // A reversal must go through `reverseClaim`; as a plain event it is a caller bug.
  const refuseReversal = async (): Promise<Result> => {
    await expect(apply()).rejects.toThrow(InvalidRequest);
    return { ok: false };
  };
  return call(
    name,
    { body: event.type, footprint: [transition], transition },
    event.type === 'partner_reversed' ? refuseReversal : apply,
  );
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
        stored(`claim:${record.claimId}`, amount),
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
