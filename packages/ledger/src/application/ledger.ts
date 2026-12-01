import {
  transition,
  type TransitionOutcome,
  type TransitionRejection,
} from '../domain/claim-lifecycle.js';
import {
  INITIAL_CLAIM_VIEW,
  sameClaim,
  statusOf,
  transitionRow,
  type ClaimRecord,
  type ClaimView,
} from '../domain/claims.js';
import {
  ClaimMismatch,
  ClaimReserveViolation,
  CurrencyMismatch,
  IdempotencyConflict,
  OverCommitted,
  type ClaimRejection,
  type PostRejection,
} from '../domain/errors.js';
import {
  assertBalanced,
  requestHash,
  summarize,
  touchedScopes,
  type AccountKind,
  type Currency,
  type PeriodSummary,
  type PostingRequest,
} from '../domain/journal.js';
import { err, ok, type Result } from '../domain/result.js';
import type { LedgerRepository, LedgerTx } from './ports.js';
import { parseClaimEvent, parseClaimId, parseClaimRecord, parsePostingRequest } from './schemas.js';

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
export interface Ledger {
  /** Posts any balanced set of entries once per idempotency key. `request` is validated first. */
  postTransaction(request: unknown): Promise<PostOutcome>;
  /** `AllowanceFunded`: credit `authorized` against the system `source`. */
  fundAllowance(cmd: FundAllowance): Promise<PostOutcome>;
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
}

export interface OpenClaimResult {
  readonly status: 'created' | 'replayed';
}

/** The refusal a rollback signal stands for, or undefined when `error` is not one. */
function asRejection(error: unknown): PostRejection | undefined {
  if (error instanceof IdempotencyConflict) {
    return { kind: 'IdempotencyConflict', idempotencyKey: error.idempotencyKey };
  }
  if (error instanceof OverCommitted) {
    return { kind: 'OverCommitted', scope: error.scope, unusedAfter: error.unusedAfter };
  }
  if (error instanceof CurrencyMismatch) {
    return { kind: 'CurrencyMismatch', currency: error.currency };
  }
  if (error instanceof ClaimReserveViolation) {
    return { kind: error.kind, claimId: error.claimId, reservedAfter: error.reservedAfter };
  }
  if (error instanceof ClaimMismatch) return { kind: error.kind, claimId: error.claimId };
  return undefined;
}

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

async function currentView(tx: LedgerTx, claimId: string): Promise<ClaimView> {
  const latest = await tx.latestClaimTransition(claimId);
  return latest ? { status: statusOf(latest), seq: latest.seq } : INITIAL_CLAIM_VIEW;
}

export function createLedger({ repo, newId }: LedgerDeps): Ledger {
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
  async function post(tx: LedgerTx, request: PostingRequest): Promise<PostResult> {
    const scopes = touchedScopes(request.entries);
    await tx.lockScopes(scopes);
    const guardedClaimId = movesClaimReserve(request) ? request.claimId : null;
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

    await tx.insertTransaction({
      id: txnId,
      kind: request.kind,
      claimId: request.claimId,
      currency: request.currency,
      entries: request.entries,
    });
    for (const scope of scopes) {
      const { unused } = summarize(await tx.scopeTotals(scope));
      if (unused < 0n) throw new OverCommitted(scope, unused);
    }
    if (guardedClaim) await assertClaimReserveInRange(tx, guardedClaim);
    return { status: 'created', txnId };
  }

  // Validation and the balance rule run first, once, before a connection is taken: a bad request
  // never uses the pool, and the copy made here is what gets posted even if the caller changes
  // its own array while the posting waits for a connection or a lock.
  const postTransaction: Ledger['postTransaction'] = async (input) => {
    const request = parsePostingRequest(input);
    assertBalanced(request.entries);
    try {
      return ok(await repo.withTransaction((tx) => post(tx, request)));
    } catch (error) {
      const rejection = asRejection(error);
      if (rejection) return err(rejection);
      throw error;
    }
  };

  return {
    postTransaction,

    fundAllowance: (cmd) =>
      postTransaction({
        idempotencyKey: cmd.idempotencyKey,
        kind: 'fund',
        claimId: null,
        currency: cmd.currency,
        entries: [
          { account: { scope: cmd.scope, kind: 'source' }, direction: 'debit', amount: cmd.amount },
          {
            account: { scope: cmd.scope, kind: 'authorized' },
            direction: 'credit',
            amount: cmd.amount,
          },
        ],
      }),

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
  };
}
