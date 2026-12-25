import {
  transition,
  type TransitionOutcome,
  type TransitionRejection,
} from '../domain/claim-lifecycle.js';
import {
  sameClaim,
  transitionRow,
  type ClaimRecord,
  type ClaimView,
  type PostSettlementAdjustment,
} from '../domain/claims.js';
import {
  ClaimMismatch,
  ClaimReleaseViolation,
  ClaimReserveViolation,
  CurrencyMismatch,
  IdempotencyConflict,
  InvalidAmount,
  InvalidRequest,
  OverCommitted,
  OverRestored,
  type ClaimRejection,
  type PostRejection,
} from '../domain/errors.js';
import {
  assertBalanced,
  assertCallerPosting,
  MAX_AMOUNT,
  requestHash,
  summarize,
  touchedScopes,
  type AccountKind,
  type Currency,
  type PeriodSummary,
  type PostingRequest,
} from '../domain/journal.js';
import { err, ok, type Result } from '../domain/result.js';
import { currentView } from './claim-view.js';
import { createFxLedger, type FxLedger } from './fx.js';
import type { LedgerRepository, LedgerTx } from './ports.js';
import {
  parseClaimEvent,
  parseClaimId,
  parseClaimRecord,
  parsePostingRequest,
  parseRaiseFunding,
  parseRecordFxAdjustment,
  parseReverseClaim,
  type RaiseFundingInput,
  type RecordFxAdjustmentInput,
  type ReverseClaimInput,
} from './schemas.js';

export interface PostResult {
  readonly status: 'created' | 'replayed';
  readonly txnId: string;
}

/** A posting either went through (created or replayed) or was refused with nothing written. */
export type PostOutcome = Result<PostResult, PostRejection>;

export interface FundAllowance {
  readonly idempotencyKey: string;
  readonly scope: string;
  readonly currency: Currency;
  readonly amount: bigint;
}

export interface ReserveClaim extends FundAllowance {
  readonly claimId: string;
}

/** Reserve, settle and release all move one claim's amount within its scope. */
export type ClaimPosting = ReserveClaim;

export interface LedgerDeps {
  readonly repo: LedgerRepository;
  /** Id generator, injected by the composition root so this layer stays free of platform APIs. */
  readonly newId: () => string;
}

/**
 * Posting methods resolve to a `PostOutcome`: refusals come back as values (see `PostRejection`).
 * They still throw for a malformed request (a caller bug) and for infrastructure failures (retry).
 */
export interface Ledger extends FxLedger {
  /** Posts any balanced set of entries once per idempotency key. `request` is validated first. */
  postTransaction(request: unknown): Promise<PostOutcome>;
  /** `AllowanceFunded`: credit `authorized` against the system `source`. */
  fundAllowance(cmd: FundAllowance): Promise<PostOutcome>;
  /**
   * Funds the scope up to `total`: posts the difference to what was funded so far, or nothing.
   * Safe to repeat and to race: the scope ends at the highest total anyone named.
   */
  raiseFunding(cmd: RaiseFundingInput): Promise<Result<RaiseFundingResult, PostRejection>>;
  /** Sets aside `amount` for a claim; refused when it would push `unused` below zero. */
  reserveClaim(cmd: ReserveClaim): Promise<PostOutcome>;
  /**
   * The partner paid: `reserved → released`. Use a key per partner payout, so a second payout
   * for the same claim is refused (`ClaimNotReserved`) instead of replayed.
   */
  settleClaim(cmd: ClaimPosting): Promise<PostOutcome>;
  /** The partner failed: `reserved → source`, which gives the amount back to the period's cap. */
  releaseClaim(cmd: ClaimPosting): Promise<PostOutcome>;
  periodSummary(scope: string): Promise<PeriodSummary>;

  /** Records the claim once. Replaying the same record is ok; another record under the id is not. */
  openClaim(claim: unknown): Promise<Result<OpenClaimResult, ClaimRejection>>;
  /**
   * Applies one event under a per-claim lock through `transition()`, and stores the new status
   * when it changed. Repeats and stale events come back `changed: false` and store nothing.
   */
  applyClaimEvent(
    claimId: unknown,
    event: unknown,
  ): Promise<Result<TransitionOutcome, ClaimRejection | TransitionRejection>>;
  claimStatus(claimId: unknown): Promise<Result<ClaimView, ClaimRejection>>;
  /** The claim's stored record (scope, currency, amount), or `UnknownClaim` when it was never opened. */
  claimRecord(claimId: unknown): Promise<Result<ClaimRecord, ClaimRejection>>;
  /**
   * A partner reversed a payout. `paid → reversed` refunds the released amount and, when the
   * claim's period is still the caller's `currentScope`, restores it to the cap. After the claim
   * already `settled`, the return is recorded as a post-settlement adjustment instead and the
   * claim stays `settled`. Idempotent per (`claimId`, `partnerPayoutId`).
   */
  reverseClaim(
    cmd: ReverseClaimInput,
  ): Promise<Result<ReverseClaimResult, PostRejection | ClaimRejection | TransitionRejection>>;
  /**
   * Records a currency difference on a `paid`/`settled` claim: debit `fx_adjustment` against
   * `source`. Exempt from `OverCommitted` (a real loss, not a cap overrun), idempotent per
   * (`claimId`, `partnerPayoutId`).
   */
  recordFxAdjustment(cmd: RecordFxAdjustmentInput): Promise<PostOutcome>;
  /** Every recorded reversal for the claim, oldest first. */
  claimAdjustments(
    claimId: unknown,
  ): Promise<Result<readonly PostSettlementAdjustment[], ClaimRejection>>;
}

export interface RaiseFundingResult {
  readonly status: 'raised' | 'unchanged';
}

export interface OpenClaimResult {
  readonly status: 'created' | 'replayed';
}

/** What `reverseClaim` did: a live reversal of a `paid` claim, or a record made after `settled`. */
export interface ReverseClaimResult {
  readonly status: 'created' | 'replayed';
  readonly recordedAs: 'reversed' | 'post_settlement_adjustment';
  /** True when the restore journal entry was posted (the claim's period is still open). */
  readonly restored: boolean;
}

/** The refusal a rollback signal stands for, or undefined when `error` is not one. */
function asRejection(error: unknown): PostRejection | undefined {
  if (error instanceof IdempotencyConflict) {
    return { kind: 'IdempotencyConflict', idempotencyKey: error.idempotencyKey };
  }
  if (error instanceof OverCommitted) {
    return { kind: 'OverCommitted', scope: error.scope, unusedAfter: error.unusedAfter };
  }
  if (error instanceof OverRestored) {
    return {
      kind: 'OverRestored',
      scope: error.scope,
      restored: error.restored,
      refunded: error.refunded,
    };
  }
  if (error instanceof CurrencyMismatch) {
    return { kind: 'CurrencyMismatch', currency: error.currency };
  }
  if (error instanceof ClaimReserveViolation) {
    return { kind: error.kind, claimId: error.claimId, reservedAfter: error.reservedAfter };
  }
  if (error instanceof ClaimReleaseViolation) {
    return { kind: 'ClaimNotReleased', claimId: error.claimId, releasedAfter: error.releasedAfter };
  }
  if (error instanceof ClaimMismatch) return { kind: error.kind, claimId: error.claimId };
  return undefined;
}

const fundPosting = (cmd: FundAllowance): PostingRequest => ({
  idempotencyKey: cmd.idempotencyKey,
  kind: 'fund',
  claimId: null,
  currency: cmd.currency,
  entries: [
    { account: { scope: cmd.scope, kind: 'source' }, direction: 'debit', amount: cmd.amount },
    { account: { scope: cmd.scope, kind: 'authorized' }, direction: 'credit', amount: cmd.amount },
  ],
});

/** A posting that moves one claim's money: same fields for reserve, settle and release. */
const claimPosting = (
  cmd: ClaimPosting,
  kind: 'reserve' | 'settle' | 'release',
  debit: AccountKind,
  credit: AccountKind,
): PostingRequest => ({
  idempotencyKey: cmd.idempotencyKey,
  kind,
  claimId: cmd.claimId,
  currency: cmd.currency,
  entries: [
    { account: { scope: cmd.scope, kind: debit }, direction: 'debit', amount: cmd.amount },
    { account: { scope: cmd.scope, kind: credit }, direction: 'credit', amount: cmd.amount },
  ],
});

const movesClaimReserve = (request: PostingRequest): boolean =>
  request.claimId !== null && request.entries.some((e) => e.account.kind === 'reserved');

const movesClaimReleased = (request: PostingRequest): boolean =>
  request.claimId !== null && request.entries.some((e) => e.account.kind === 'released');

/** The reversal refund: gives the released money back, then books it as `refunded`. */
const refundRequest = (claim: ClaimRecord, partnerPayoutId: string): PostingRequest => ({
  idempotencyKey: `refund:${claim.claimId}:${partnerPayoutId}`,
  kind: 'refund',
  claimId: claim.claimId,
  currency: claim.currency,
  entries: [
    {
      account: { scope: claim.scope, kind: 'released' },
      direction: 'credit',
      amount: claim.amount,
    },
    { account: { scope: claim.scope, kind: 'refunded' }, direction: 'debit', amount: claim.amount },
  ],
});

/** The reversal restore: hands the returned money back into the period's cap. */
const restoreRequest = (claim: ClaimRecord, partnerPayoutId: string): PostingRequest => ({
  idempotencyKey: `restore:${claim.claimId}:${partnerPayoutId}`,
  kind: 'restore',
  claimId: claim.claimId,
  currency: claim.currency,
  entries: [
    { account: { scope: claim.scope, kind: 'source' }, direction: 'debit', amount: claim.amount },
    {
      account: { scope: claim.scope, kind: 'restored' },
      direction: 'credit',
      amount: claim.amount,
    },
  ],
});

/**
 * A posting that moves a claim's `reserved` needs the opened claim, and must move exactly the
 * claim's amount, in its currency, within its scope. Otherwise the guard below could net a reserve
 * in one scope against a settle in another, or split an exit into parts (found in review of 04a).
 */
function assertMatchesClaim(
  request: PostingRequest,
  claimId: string,
  claim: ClaimRecord | undefined,
): asserts claim is ClaimRecord {
  if (!claim) throw new ClaimMismatch(claimId, 'UnknownClaim');
  const matches =
    request.currency === claim.currency &&
    request.entries.every((e) => e.account.scope === claim.scope && e.amount === claim.amount);
  if (!matches) throw new ClaimMismatch(claimId);
}

/**
 * L1 at the ledger, on cumulative totals (not the net, which a re-reserve after an exit would
 * reset): at most the claim's amount is ever set aside (`ClaimOverReserved`), and no more leaves
 * than was set aside (`ClaimNotReserved`). With exact amounts that is one reserve and one exit per
 * claim: a second settle, a release after a settle, or a reserve-settle-reserve-settle is refused.
 * The caller holds the claim lock. `reservedAfter` is the net for the first refusal and the total
 * ever set aside for the second.
 */
async function assertClaimReserveInRange(tx: LedgerTx, claim: ClaimRecord): Promise<void> {
  const { debits: setAside, credits: left } = await tx.claimReservedTotals(claim.claimId);
  if (left > setAside) {
    throw new ClaimReserveViolation('ClaimNotReserved', claim.claimId, setAside - left);
  }
  if (setAside > claim.amount) {
    throw new ClaimReserveViolation('ClaimOverReserved', claim.claimId, setAside);
  }
}

/**
 * L1 on refunds, on cumulative totals: no refund can credit back more `released` than was ever
 * released for the claim. A plain settle only debits, so it always passes; a refund (credit) is
 * refused once it would go past zero. The caller holds the claim lock.
 */
async function assertClaimReleasedInRange(tx: LedgerTx, claim: ClaimRecord): Promise<void> {
  const { debits: released, credits: refunded } = await tx.claimReleasedTotals(claim.claimId);
  if (refunded > released) {
    throw new ClaimReleaseViolation(claim.claimId, released - refunded);
  }
}

/**
 * Runs a unit of work and turns a thrown refusal into a value. The refusal is thrown inside the
 * unit of work so the database rolls everything back first; only then does it become a result.
 */
async function rollbackOnRefusal<T, E>(
  work: () => Promise<Result<T, E>>,
): Promise<Result<T, E | PostRejection>> {
  try {
    return await work();
  } catch (error) {
    const rejection = asRejection(error);
    if (rejection) return err(rejection);
    throw error;
  }
}

/** The fx difference the partner debited on top of the reserve: debit `fx_adjustment`. */
const fxAdjustmentRequest = (claim: ClaimRecord, cmd: RecordFxAdjustmentInput): PostingRequest => ({
  idempotencyKey: `fx:${claim.claimId}:${cmd.partnerPayoutId}`,
  kind: 'fx_adjustment',
  claimId: claim.claimId,
  currency: claim.currency,
  entries: [
    {
      account: { scope: claim.scope, kind: 'fx_adjustment' },
      direction: 'debit',
      amount: cmd.amount,
    },
    { account: { scope: claim.scope, kind: 'source' }, direction: 'credit', amount: cmd.amount },
  ],
});

/**
 * What the first reversal for this payout did, read back from the rows it wrote. The refund hash
 * cannot see the adjustment reason, so a retry that names another reason is a changed request
 * (`IdempotencyConflict`), not a silent replay. `currentScope` is deliberately not compared: the
 * second trigger may arrive in a later period and must still replay (R5).
 */
async function replayedReversal(
  tx: LedgerTx,
  claim: ClaimRecord,
  cmd: ReverseClaimInput,
): Promise<ReverseClaimResult> {
  const { partnerPayoutId } = cmd;
  const adjustment = await tx.findPostSettlementAdjustment(claim.claimId, partnerPayoutId);
  if (adjustment && adjustment.reason !== cmd.adjustmentReason) {
    throw new IdempotencyConflict(refundRequest(claim, partnerPayoutId).idempotencyKey);
  }
  const restore = await tx.findIdempotencyKey(
    restoreRequest(claim, partnerPayoutId).idempotencyKey,
  );
  return {
    status: 'replayed',
    recordedAs: adjustment ? 'post_settlement_adjustment' : 'reversed',
    restored: restore !== undefined,
  };
}

export function createLedger({ repo, newId }: LedgerDeps): Ledger {
  /**
   * Internal-only posting knobs. `allowNegativeUnused` lets the fx-adjustment posting drive a
   * scope's `unused` below zero (a currency difference is a real loss, not a cap overrun); it is
   * set by `recordFxAdjustment` and never read from a caller's request.
   */
  interface PostOptions {
    readonly allowNegativeUnused?: boolean;
  }

  /**
   * The only way entries reach the journal. Every posting, whatever its kind:
   * 1. is already validated and copied (see `postTransaction`),
   * 2. locks each touched scope in one fixed order (no deadlock, and the cap check below cannot
   *    interleave with another writer of the same scope),
   * 3. claims the idempotency key once (L3),
   * 4. writes, then re-derives `unused` per scope and rolls everything back if one went negative.
   * A refusal is thrown here, not returned, because throwing is what rolls the unit of work back;
   * `postTransaction` turns it into a value once the rollback is done.
   * Correctness relies on READ COMMITTED (each statement after the lock sees fresh data); the
   * repository starts every unit of work at that level.
   */
  async function post(
    tx: LedgerTx,
    request: PostingRequest,
    options: PostOptions = {},
  ): Promise<PostResult> {
    const scopes = touchedScopes(request.entries);
    await tx.lockScopes(scopes);
    const guardedClaimId =
      movesClaimReserve(request) || movesClaimReleased(request) ? request.claimId : null;
    let guardedClaim: ClaimRecord | undefined;
    if (guardedClaimId !== null) {
      // Lock order is always scopes, then claim (applyClaimEvent takes the claim lock only), so
      // two writers of one claim serialise even if they name different scopes.
      await tx.lockClaim(guardedClaimId);
      const found = await tx.findClaim(guardedClaimId);
      assertMatchesClaim(request, guardedClaimId, found);
      guardedClaim = found;
    }

    const hash = requestHash(request);
    const txnId = newId();
    const claim = await tx.claimIdempotencyKey(request.idempotencyKey, hash, txnId);
    if (claim.outcome === 'exists') {
      if (claim.requestHash !== hash) throw new IdempotencyConflict(request.idempotencyKey);
      return { status: 'replayed', txnId: claim.txnId };
    }

    // The scope's `unused` before the posting: `OverCommitted` now refuses only a posting that
    // makes it worse, so a restore that climbs back out of a hole is allowed.
    const unusedBefore = new Map<string, bigint>();
    for (const scope of scopes) {
      const { unused } = summarize(await tx.scopeTotals(scope));
      unusedBefore.set(scope, unused);
    }

    await tx.insertTransaction({
      id: txnId,
      kind: request.kind,
      claimId: request.claimId,
      currency: request.currency,
      entries: request.entries,
    });
    for (const scope of scopes) {
      const { unused, restored, refunded } = summarize(await tx.scopeTotals(scope));
      // `restored` is credit-normal: it may only hand back money that was refunded first.
      if (restored > refunded) throw new OverRestored(scope, restored, refunded);
      if (!options.allowNegativeUnused && unused < 0n && unused < (unusedBefore.get(scope) ?? 0n)) {
        throw new OverCommitted(scope, unused);
      }
    }
    if (guardedClaim) {
      if (movesClaimReserve(request)) await assertClaimReserveInRange(tx, guardedClaim);
      if (movesClaimReleased(request)) await assertClaimReleasedInRange(tx, guardedClaim);
    }
    return { status: 'created', txnId };
  }

  /**
   * One database transaction for a reversal (ADR 0012 addendum 2026-12-09): the claim transition
   * (or the post-settlement record), the refund and, in the claim's own period, the restore.
   * Lock order matches `post`: scope first, then claim, so it cannot deadlock with a posting.
   * The refund key decides replays, not the claim state: a second trigger for the same partner
   * payout (webhook, then statement line) replays; a different payout id on an already reversed
   * claim reaches the refund guard and is refused `ClaimNotReleased`.
   */
  async function reverseInTx(
    tx: LedgerTx,
    cmd: ReverseClaimInput,
  ): Promise<Result<ReverseClaimResult, ClaimRejection | TransitionRejection>> {
    // The claim row is written once and never changes, so reading it before the locks is safe.
    const claim = await tx.findClaim(cmd.claimId);
    if (!claim) return err({ kind: 'UnknownClaim', claimId: cmd.claimId });
    await tx.lockScopes([claim.scope]);
    await tx.lockClaim(claim.claimId);

    const refund = refundRequest(claim, cmd.partnerPayoutId);
    const earlier = await tx.findIdempotencyKey(refund.idempotencyKey);
    if (earlier) {
      if (earlier.requestHash !== requestHash(refund)) {
        throw new IdempotencyConflict(refund.idempotencyKey);
      }
      return ok(await replayedReversal(tx, claim, cmd));
    }

    const view = await currentView(tx, claim.claimId);
    const outcome = transition(view.status, { type: 'partner_reversed' });
    // Refused before anything is written (reserved, payout_unknown, failed, requested).
    if (!outcome.ok) return outcome;

    const posted = await post(tx, refund);
    let recordedAs: ReverseClaimResult['recordedAs'];
    if (outcome.value.changed) {
      const row = transitionRow(
        claim.claimId,
        view.seq + 1,
        view.status,
        'partner_reversed',
        outcome.value.status,
      );
      await tx.insertClaimTransition(row);
      recordedAs = 'reversed';
    } else if (view.status.state === 'settled') {
      await tx.insertPostSettlementAdjustment({
        id: newId(),
        claimId: claim.claimId,
        partnerPayoutId: cmd.partnerPayoutId,
        reason: cmd.adjustmentReason,
        refundTxnId: posted.txnId,
      });
      recordedAs = 'post_settlement_adjustment';
    } else {
      // `reversed` with a new payout id: the refund guard above must already have refused it.
      throw new Error(`claim ${claim.claimId}: refund posted for a ${view.status.state} claim`);
    }

    // Same period only: a closed period's cap mirrors a limit that has already reset.
    const restored = cmd.currentScope === claim.scope;
    if (restored) await post(tx, restoreRequest(claim, cmd.partnerPayoutId));
    return ok({ status: 'created', recordedAs, restored });
  }

  /**
   * A recorded fact (the partner debited more USDC than reserved, ADR 0014), so it may push
   * `unused` below zero; the exemption is an internal flag no caller request can set.
   */
  async function fxAdjustInTx(tx: LedgerTx, cmd: RecordFxAdjustmentInput): Promise<PostOutcome> {
    const claim = await tx.findClaim(cmd.claimId);
    if (!claim) return err({ kind: 'UnknownClaim', claimId: cmd.claimId });
    await tx.lockScopes([claim.scope]);
    await tx.lockClaim(claim.claimId);
    const request = fxAdjustmentRequest(claim, cmd);
    // Replay first: a recorded adjustment stays replayable after the claim moves on (reversed),
    // and a changed retry gets `IdempotencyConflict`, whatever its amount.
    const earlier = await tx.findIdempotencyKey(request.idempotencyKey);
    if (earlier) {
      if (earlier.requestHash !== requestHash(request)) {
        throw new IdempotencyConflict(request.idempotencyKey);
      }
      return ok({ status: 'replayed', txnId: earlier.txnId });
    }
    if (cmd.amount > claim.amount) {
      throw new InvalidAmount(`fx adjustment must not exceed the claim amount ${claim.amount}`);
    }
    const { status } = await currentView(tx, claim.claimId);
    // A returned payout (reversed, or settled with a refund) has no FX leg left to adjust.
    const { credits: refunded } = await tx.claimReleasedTotals(claim.claimId);
    if ((status.state !== 'paid' && status.state !== 'settled') || refunded > 0n) {
      return err({ kind: 'ClaimNotPaid', claimId: claim.claimId });
    }
    // The exemption from `OverCommitted` is bounded here instead: each new payout id could
    // otherwise add up to the claim amount again and push `unused` down without limit.
    const { debits: booked } = await tx.claimFxTotals(claim.claimId);
    if (booked + cmd.amount > claim.amount) {
      return err({
        kind: 'FxAdjustmentExceedsClaim',
        claimId: claim.claimId,
        totalAfter: booked + cmd.amount,
      });
    }
    return ok(await post(tx, request, { allowNegativeUnused: true }));
  }

  /** `authorized` counts funding only: releases and refunds move other accounts. */
  async function raiseInTx(tx: LedgerTx, cmd: RaiseFundingInput): Promise<RaiseFundingResult> {
    const { scope, currency, total } = cmd;
    // Locked before the read, so two raises cannot both add to the same figure.
    await tx.lockScopes([scope]);
    // Posting would refuse it too, but nothing is posted at or below what is funded.
    if (await tx.holdsOtherCurrency(scope, currency)) {
      throw new CurrencyMismatch(currency, `scope ${scope} already holds another currency`);
    }
    const { authorized } = summarize(await tx.scopeTotals(scope));
    if (total <= authorized) return { status: 'unchanged' };
    const idempotencyKey = `raise:${scope}:${total}`;
    await post(tx, fundPosting({ idempotencyKey, scope, currency, amount: total - authorized }));
    return { status: 'raised' };
  }

  // Validation and the balance rule run first, once, before a connection is taken: a bad request
  // never uses the pool, and the copy made here is what gets posted even if the caller changes
  // its own array while the posting waits for a connection or a lock.
  const postTransaction: Ledger['postTransaction'] = async (input) => {
    const request = parsePostingRequest(input);
    assertBalanced(request.entries);
    assertCallerPosting(request);
    return rollbackOnRefusal(async () => ok(await repo.withTransaction((tx) => post(tx, request))));
  };

  return {
    ...createFxLedger(repo),
    postTransaction,

    fundAllowance: (cmd) => postTransaction(fundPosting(cmd)),

    raiseFunding: async (input) => {
      const cmd = parseRaiseFunding(input);
      return rollbackOnRefusal(async () =>
        ok(await repo.withTransaction((tx) => raiseInTx(tx, cmd))),
      );
    },

    reserveClaim: (cmd) => postTransaction(claimPosting(cmd, 'reserve', 'reserved', 'source')),
    settleClaim: (cmd) => postTransaction(claimPosting(cmd, 'settle', 'released', 'reserved')),
    releaseClaim: (cmd) => postTransaction(claimPosting(cmd, 'release', 'source', 'reserved')),

    periodSummary: (scope) =>
      repo.withTransaction(async (tx) => summarize(await tx.scopeTotals(scope))),

    openClaim: async (input) => {
      const claim = parseClaimRecord(input);
      return repo.withTransaction(async (tx) => {
        if ((await tx.insertClaim(claim)) === 'inserted') return ok({ status: 'created' });
        const existing = await tx.findClaim(claim.claimId);
        if (existing && sameClaim(existing, claim)) return ok({ status: 'replayed' });
        return err({ kind: 'ClaimConflict', claimId: claim.claimId });
      });
    },

    applyClaimEvent: async (claimIdInput, eventInput) => {
      const claimId = parseClaimId(claimIdInput);
      const event = parseClaimEvent(eventInput);
      // A reversal moves money (refund, restore) in the same transaction as the status change;
      // applying the event alone would leave a `reversed` claim that was never refunded.
      if (event.type === 'partner_reversed') {
        throw new InvalidRequest('partner_reversed is applied only through reverseClaim');
      }
      return repo.withTransaction(async (tx) => {
        await tx.lockClaim(claimId);
        if (!(await tx.findClaim(claimId))) return err({ kind: 'UnknownClaim', claimId });
        const view = await currentView(tx, claimId);
        const outcome = transition(view.status, event);
        if (outcome.ok && outcome.value.changed) {
          const row = transitionRow(
            claimId,
            view.seq + 1,
            view.status,
            event.type,
            outcome.value.status,
          );
          await tx.insertClaimTransition(row);
        }
        return outcome;
      });
    },

    claimStatus: async (claimIdInput) => {
      const claimId = parseClaimId(claimIdInput);
      return repo.withTransaction(async (tx) => {
        if (!(await tx.findClaim(claimId))) return err({ kind: 'UnknownClaim', claimId });
        return ok(await currentView(tx, claimId));
      });
    },

    claimRecord: async (claimIdInput) => {
      const claimId = parseClaimId(claimIdInput);
      return repo.withTransaction(async (tx) => {
        const claim = await tx.findClaim(claimId);
        if (!claim) return err({ kind: 'UnknownClaim', claimId });
        return ok(claim);
      });
    },

    reverseClaim: async (input) => {
      const cmd = parseReverseClaim(input);
      // Refusals are thrown inside the unit of work so it rolls back, then turned into values
      // here. Returning an error from inside `withTransaction` would commit what was written.
      return rollbackOnRefusal(() => repo.withTransaction((tx) => reverseInTx(tx, cmd)));
    },

    recordFxAdjustment: async (input) => {
      const cmd = parseRecordFxAdjustment(input);
      if (cmd.amount < 1n || cmd.amount > MAX_AMOUNT) {
        throw new InvalidAmount(`fx adjustment must be between 1 and ${MAX_AMOUNT}`);
      }
      return rollbackOnRefusal(() => repo.withTransaction((tx) => fxAdjustInTx(tx, cmd)));
    },

    claimAdjustments: async (claimIdInput) => {
      const claimId = parseClaimId(claimIdInput);
      return repo.withTransaction(async (tx) => {
        if (!(await tx.findClaim(claimId))) return err({ kind: 'UnknownClaim', claimId });
        return ok(await tx.listPostSettlementAdjustments(claimId));
      });
    },
  };
}
