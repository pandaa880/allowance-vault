import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createLedger } from '../../src/application/ledger.js';
import type { LedgerRepository } from '../../src/application/ports.js';
import {
  ClaimMismatch,
  ClaimReleaseViolation,
  ClaimReserveViolation,
  CurrencyMismatch,
  IdempotencyConflict,
  InvalidRequest,
  LockTimeout,
  OverCommitted,
  OverRestored,
  UnbalancedTransaction,
} from '../../src/domain/errors.js';
import { err, ok } from '../../src/domain/result.js';

// No database: the repository fails the way the real one does, so these tests pin only how the
// use case turns failures into results. The pg integration tests cover the same paths for real.
const failingWith = (error: unknown): LedgerRepository => ({
  withTransaction: () => Promise.reject(error),
});
const unreachable: LedgerRepository = {
  withTransaction: () => Promise.reject(new Error('the repository must not be called')),
};
const ledgerOver = (repo: LedgerRepository) => createLedger({ repo, newId: randomUUID });

const fund = (repo: LedgerRepository) =>
  ledgerOver(repo).fundAllowance({
    idempotencyKey: randomUUID(),
    scope: 'period-1',
    currency: 'USDC',
    amount: 10n,
  });

const accepting: LedgerRepository = {
  withTransaction: (work) =>
    work({
      lockScopes: () => Promise.resolve(),
      claimIdempotencyKey: () => Promise.resolve({ outcome: 'claimed' }),
      findIdempotencyKey: () => Promise.resolve(undefined),
      insertTransaction: () => Promise.resolve(),
      holdsOtherCurrency: () => Promise.resolve(false),
      scopeTotals: () => Promise.resolve({}),
      lockClaim: () => Promise.resolve(),
      insertClaim: () => Promise.resolve('inserted'),
      findClaim: () => Promise.resolve(undefined),
      latestClaimTransition: () => Promise.resolve(undefined),
      insertClaimTransition: () => Promise.resolve(),
      claimReservedTotals: () => Promise.resolve({ debits: 0n, credits: 0n }),
      claimReleasedTotals: () => Promise.resolve({ debits: 0n, credits: 0n }),
      claimFxTotals: () => Promise.resolve({ debits: 0n, credits: 0n }),
      insertPostSettlementAdjustment: () => Promise.resolve(),
      findPostSettlementAdjustment: () => Promise.resolve(undefined),
      listPostSettlementAdjustments: () => Promise.resolve([]),
      findFxTerms: () => Promise.resolve(undefined),
      insertFxTerms: () => Promise.resolve(),
      insertConfirmedRate: () => Promise.resolve(),
      listConfirmedRates: () => Promise.resolve([]),
      findQuote: () => Promise.resolve(undefined),
      insertQuote: () => Promise.resolve('inserted'),
      listQuotes: () => Promise.resolve([]),
    }),
};

it('a posting that goes through comes back as ok', async () => {
  const outcome = await fund(accepting);
  expect(outcome).toMatchObject({ ok: true, value: { status: 'created' } });
});

describe('expected refusals come back as values', () => {
  it('IdempotencyConflict', async () => {
    const outcome = await fund(failingWith(new IdempotencyConflict('key-1')));
    expect(outcome).toEqual(err({ kind: 'IdempotencyConflict', idempotencyKey: 'key-1' }));
  });

  it('OverCommitted, with the scope and how far it would go below zero', async () => {
    const outcome = await fund(failingWith(new OverCommitted('period-1', -7n)));
    expect(outcome).toEqual(err({ kind: 'OverCommitted', scope: 'period-1', unusedAfter: -7n }));
  });

  it('CurrencyMismatch, with the currency that was refused', async () => {
    const outcome = await fund(failingWith(new CurrencyMismatch('USDC', 'scope holds INR')));
    expect(outcome).toEqual(err({ kind: 'CurrencyMismatch', currency: 'USDC' }));
  });

  it.each(['ClaimMismatch', 'UnknownClaim'] as const)('%s, with the claim', async (kind) => {
    const outcome = await fund(failingWith(new ClaimMismatch('c-1', kind)));
    expect(outcome).toEqual(err({ kind, claimId: 'c-1' }));
  });

  it.each(['ClaimNotReserved', 'ClaimOverReserved'] as const)(
    '%s, with the claim and the balance it would have left',
    async (kind) => {
      const outcome = await fund(failingWith(new ClaimReserveViolation(kind, 'c-1', -5n)));
      expect(outcome).toEqual(err({ kind, claimId: 'c-1', reservedAfter: -5n }));
    },
  );

  it('OverRestored, with the scope and both balances', async () => {
    const outcome = await fund(failingWith(new OverRestored('period-1', 12n, 10n)));
    expect(outcome).toEqual(
      err({ kind: 'OverRestored', scope: 'period-1', restored: 12n, refunded: 10n }),
    );
  });

  it('ClaimNotReleased, with the claim and the released balance it would have left', async () => {
    const outcome = await fund(failingWith(new ClaimReleaseViolation('c-1', -5n)));
    expect(outcome).toEqual(err({ kind: 'ClaimNotReleased', claimId: 'c-1', releasedAfter: -5n }));
  });
});

describe('claim inputs are validated before the repository is used', () => {
  it.each([
    ['openClaim', () => ledgerOver(unreachable).openClaim({ claimId: 'not-a-uuid' })],
    ['claimStatus', () => ledgerOver(unreachable).claimStatus('not-a-uuid')],
    [
      'applyClaimEvent (bad event)',
      () => ledgerOver(unreachable).applyClaimEvent(randomUUID(), { type: 'paid' }),
    ],
    [
      'applyClaimEvent (partner_paid without the receipt flag)',
      () => ledgerOver(unreachable).applyClaimEvent(randomUUID(), { type: 'partner_paid' }),
    ],
  ])('%s throws InvalidRequest', async (_name, call) => {
    await expect(call()).rejects.toBeInstanceOf(InvalidRequest);
  });

  it('openClaim refuses a zero amount', async () => {
    const claim = { claimId: randomUUID(), scope: 'p1', currency: 'USDC', amount: 0n };
    await expect(ledgerOver(unreachable).openClaim(claim)).rejects.toBeInstanceOf(InvalidRequest);
  });
});

describe('claimRecord', () => {
  const claim = {
    claimId: '0b9d6c1e-4f3a-4a8e-9a51-1f2e3d4c5b6a',
    scope: 'period-1',
    currency: 'USDC',
    amount: 1_234_567n,
  } as const;

  const repoReturning = (found: typeof claim | undefined): LedgerRepository => ({
    withTransaction: (work) =>
      work({
        lockScopes: () => Promise.resolve(),
        claimIdempotencyKey: () => Promise.resolve({ outcome: 'claimed' }),
        findIdempotencyKey: () => Promise.resolve(undefined),
        insertTransaction: () => Promise.resolve(),
        holdsOtherCurrency: () => Promise.resolve(false),
        scopeTotals: () => Promise.resolve({}),
        lockClaim: () => Promise.resolve(),
        insertClaim: () => Promise.resolve('inserted'),
        findClaim: () => Promise.resolve(found),
        latestClaimTransition: () => Promise.resolve(undefined),
        insertClaimTransition: () => Promise.resolve(),
        claimReservedTotals: () => Promise.resolve({ debits: 0n, credits: 0n }),
        claimReleasedTotals: () => Promise.resolve({ debits: 0n, credits: 0n }),
        claimFxTotals: () => Promise.resolve({ debits: 0n, credits: 0n }),
        insertPostSettlementAdjustment: () => Promise.resolve(),
        findPostSettlementAdjustment: () => Promise.resolve(undefined),
        listPostSettlementAdjustments: () => Promise.resolve([]),
        findFxTerms: () => Promise.resolve(undefined),
        insertFxTerms: () => Promise.resolve(),
        insertConfirmedRate: () => Promise.resolve(),
        listConfirmedRates: () => Promise.resolve([]),
        findQuote: () => Promise.resolve(undefined),
        insertQuote: () => Promise.resolve('inserted'),
        listQuotes: () => Promise.resolve([]),
      }),
  });

  it('returns the stored claim record', async () => {
    expect(await ledgerOver(repoReturning(claim)).claimRecord(claim.claimId)).toEqual(ok(claim));
  });

  it('returns UnknownClaim when the claim was never opened', async () => {
    expect(await ledgerOver(repoReturning(undefined)).claimRecord(claim.claimId)).toEqual(
      err({ kind: 'UnknownClaim', claimId: claim.claimId }),
    );
  });

  it('throws InvalidRequest for a malformed claim id before the repository is used', async () => {
    await expect(ledgerOver(unreachable).claimRecord('not-a-uuid')).rejects.toBeInstanceOf(
      InvalidRequest,
    );
  });
});

describe('caller bugs and infrastructure failures still throw', () => {
  it('a malformed request throws InvalidRequest before the repository is used', async () => {
    await expect(ledgerOver(unreachable).postTransaction(null)).rejects.toBeInstanceOf(
      InvalidRequest,
    );
  });

  it('an unbalanced request throws UnbalancedTransaction before the repository is used', async () => {
    const scope = 'period-1';
    const unbalanced = {
      idempotencyKey: randomUUID(),
      kind: 'reserve',
      claimId: randomUUID(),
      currency: 'USDC',
      entries: [
        { account: { scope, kind: 'reserved' }, direction: 'debit', amount: 2n },
        { account: { scope, kind: 'source' }, direction: 'credit', amount: 1n },
      ],
    };
    await expect(ledgerOver(unreachable).postTransaction(unbalanced)).rejects.toBeInstanceOf(
      UnbalancedTransaction,
    );
  });

  it('LockTimeout propagates, so the caller can retry', async () => {
    await expect(fund(failingWith(new LockTimeout('busy')))).rejects.toBeInstanceOf(LockTimeout);
  });

  it('an unknown error propagates unchanged', async () => {
    const boom = new Error('connection reset');
    await expect(fund(failingWith(boom))).rejects.toBe(boom);
  });
});
