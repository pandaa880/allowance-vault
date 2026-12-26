import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLedger, type Ledger } from '../../src/application/ledger.js';
import type { LedgerTx } from '../../src/application/ports.js';
import type { BoundQuote, FxTerms } from '../../src/domain/fx.js';
import { InvalidRequest } from '../../src/domain/errors.js';
import { err, ok } from '../../src/domain/result.js';
import { createPgLedger, createPgPool, migrate, PgLedgerRepository } from '../../src/index.js';
import { ledgerQueries } from '../../src/infrastructure/pg/queries.js';
import { databaseUrl, databaseUrlFor } from '../support/db.js';
import { DelegatingTx, wrapRepository } from '../support/delegating-tx.js';
import {
  ATTACK_TEST_TIMEOUT_MS,
  attackWithTablesLocked,
  holdClaimLock,
  inRawTransaction,
} from '../support/raw.js';
import { reversalFixtures, valueOf, type ClaimFixture } from '../support/reversal-fixtures.js';
import {
  admin,
  attacks,
  CHECK_VIOLATION,
  FOREIGN_KEY_VIOLATION,
  UNIQUE_VIOLATION,
} from '../support/sql.js';

/** A database of its own, migrated from nothing: the current 0004, and only this file's rows. */
const dbName = `fx_terms_test_${randomUUID().replaceAll('-', '')}`;

let adminPool: Pool;
let pool: Pool;
let ledger: Ledger;
let fixtures: ReturnType<typeof reversalFixtures>;
beforeAll(async () => {
  adminPool = createPgPool(databaseUrl);
  await adminPool.query(admin.createDatabase(dbName));
  pool = createPgPool(databaseUrlFor(dbName));
  await migrate(pool);
  ledger = createPgLedger(pool);
  fixtures = reversalFixtures(ledger);
});
afterAll(async () => {
  await pool.end();
  await adminPool.query(admin.dropDatabase(dbName));
  await adminPool.end();
});

const TERMS: FxTerms = {
  policyId: 'inr-default',
  policyVersion: 3,
  bandBps: 100,
  holdTtlMs: 86_400_000,
};
const RATE = 8_345n;

const quoteOf = (overrides: Partial<BoundQuote> = {}): BoundQuote => ({
  quoteId: randomUUID(),
  ratePaisePerUsdc: 8_301n,
  targetPaise: 1_024_807n,
  createdAt: 1_800_000_000_000,
  expiresAt: 1_800_000_060_000,
  ...overrides,
});

const recordTerms = (claim: ClaimFixture, terms: FxTerms = TERMS, rate: bigint = RATE) =>
  ledger.recordFxTerms({ claimId: claim.claimId, terms, ratePaisePerUsdc: rate });
const reconfirm = (claim: ClaimFixture, key: string, rate: bigint) =>
  ledger.recordConfirmedRate({
    claimId: claim.claimId,
    idempotencyKey: key,
    ratePaisePerUsdc: rate,
  });
const bind = (claim: ClaimFixture, quote: BoundQuote = quoteOf()) =>
  ledger.bindQuote({ claimId: claim.claimId, quote });
const fxOf = async (claim: ClaimFixture) => valueOf(await ledger.claimFx(claim.claimId));
const apply = async (claim: ClaimFixture, type: 'fx_hold' | 'submit_unknown' | 'reconfirmed') =>
  valueOf(await ledger.applyClaimEvent(claim.claimId, { type }));

const requestedClaim = () => fixtures.openedClaim();
async function reservedClaim(): Promise<ClaimFixture> {
  const claim = await fixtures.openedClaim();
  await fixtures.reserve(claim);
  return claim;
}
async function quotableClaim(): Promise<ClaimFixture> {
  const claim = await reservedClaim();
  valueOf(await recordTerms(claim));
  return claim;
}
async function heldClaim(): Promise<ClaimFixture> {
  const claim = await quotableClaim();
  await apply(claim, 'fx_hold');
  return claim;
}

describe('recordFxTerms', () => {
  it('stores the terms with the first confirmed rate', async () => {
    const claim = await requestedClaim();
    expect(await recordTerms(claim)).toEqual(ok({ status: 'created' }));
    expect(await fxOf(claim)).toEqual({
      terms: TERMS,
      confirmedRates: [{ seq: 1, ratePaisePerUsdc: RATE }],
      quotes: [],
    });
  });

  it('replays an identical call without adding a rate', async () => {
    const claim = await requestedClaim();
    valueOf(await recordTerms(claim));
    expect(await recordTerms(claim)).toEqual(ok({ status: 'replayed' }));
    expect((await fxOf(claim)).confirmedRates).toHaveLength(1);
  });

  it.each([
    ['policy id', { ...TERMS, policyId: 'other' }, RATE],
    ['policy version', { ...TERMS, policyVersion: 4 }, RATE],
    ['band', { ...TERMS, bandBps: 101 }, RATE],
    ['hold TTL', { ...TERMS, holdTtlMs: 1 }, RATE],
    ['first rate', TERMS, RATE + 1n],
  ] as const)('refuses a replay with another %s and keeps the first', async (_n, terms, rate) => {
    const claim = await requestedClaim();
    valueOf(await recordTerms(claim));
    expect(await recordTerms(claim, terms, rate)).toEqual(
      err({ kind: 'FxConflict', claimId: claim.claimId, record: 'terms' }),
    );
    expect(await fxOf(claim)).toMatchObject({
      terms: TERMS,
      confirmedRates: [{ seq: 1, ratePaisePerUsdc: RATE }],
    });
  });

  it('still replays after a re-confirm moved the anchor', async () => {
    const claim = await heldClaim();
    valueOf(await reconfirm(claim, 'again', 8_000n));
    expect(await recordTerms(claim)).toEqual(ok({ status: 'replayed' }));
  });

  it('refuses an unknown claim, on every FX call', async () => {
    const claimId = randomUUID();
    const unknown = err({ kind: 'UnknownClaim', claimId });
    expect(await ledger.recordFxTerms({ claimId, terms: TERMS, ratePaisePerUsdc: RATE })).toEqual(
      unknown,
    );
    expect(
      await ledger.recordConfirmedRate({ claimId, idempotencyKey: 'k', ratePaisePerUsdc: RATE }),
    ).toEqual(unknown);
    expect(await ledger.bindQuote({ claimId, quote: quoteOf() })).toEqual(unknown);
    expect(await ledger.claimFx(claimId)).toEqual(unknown);
  });

  it('a known claim without FX data reads as empty', async () => {
    const claim = await requestedClaim();
    expect(await fxOf(claim)).toEqual({ terms: null, confirmedRates: [], quotes: [] });
  });
});

describe('recordConfirmedRate', () => {
  it('appends a rate while the claim is in fx_hold; the latest is last', async () => {
    const claim = await heldClaim();
    expect(await reconfirm(claim, 'first', 8_200n)).toEqual(ok({ status: 'created', seq: 2 }));
    expect(await reconfirm(claim, 'second', 8_100n)).toEqual(ok({ status: 'created', seq: 3 }));
    expect((await fxOf(claim)).confirmedRates.map((r) => r.ratePaisePerUsdc)).toEqual([
      RATE,
      8_200n,
      8_100n,
    ]);
  });

  it('a replay adds nothing, even after the claim left fx_hold', async () => {
    const claim = await heldClaim();
    valueOf(await reconfirm(claim, 'signal-1', 8_200n));
    await apply(claim, 'reconfirmed');
    expect(await reconfirm(claim, 'signal-1', 8_200n)).toEqual(ok({ status: 'replayed', seq: 2 }));
    expect((await fxOf(claim)).confirmedRates).toHaveLength(2);
  });

  it('refuses the same key with another rate', async () => {
    const claim = await heldClaim();
    valueOf(await reconfirm(claim, 'signal-1', 8_200n));
    expect(await reconfirm(claim, 'signal-1', 8_201n)).toEqual(
      err({ kind: 'FxConflict', claimId: claim.claimId, record: 'confirmed_rate' }),
    );
    expect((await fxOf(claim)).confirmedRates).toHaveLength(2);
  });

  it('keys are per claim', async () => {
    const a = await heldClaim();
    const b = await heldClaim();
    valueOf(await reconfirm(a, 'same', 8_200n));
    expect(await reconfirm(b, 'same', 8_100n)).toEqual(ok({ status: 'created', seq: 2 }));
  });

  it.each([
    ['requested', requestedClaim],
    ['reserved', reservedClaim],
    ['paid', () => fixtures.paidClaim()],
    ['failed', () => fixtures.failedClaim()],
  ] as const)('is refused while the claim is %s', async (state, make) => {
    const claim = await make();
    valueOf(await recordTerms(claim));
    expect(await reconfirm(claim, 'k', 8_200n)).toEqual(
      err({ kind: 'FxStateRefused', claimId: claim.claimId, state }),
    );
    expect((await fxOf(claim)).confirmedRates).toHaveLength(1);
  });

  it('is refused without terms, even in fx_hold', async () => {
    const claim = await reservedClaim();
    await apply(claim, 'fx_hold');
    expect(await reconfirm(claim, 'k', 8_200n)).toEqual(
      err({ kind: 'FxTermsMissing', claimId: claim.claimId }),
    );
  });

  it('concurrent re-confirms with one key add one rate', async () => {
    const claim = await heldClaim();
    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () => reconfirm(claim, 'race', 8_200n)),
    );
    expect(outcomes.map((o) => valueOf(o).status).toSorted()).toEqual([
      'created',
      'replayed',
      'replayed',
      'replayed',
    ]);
    expect((await fxOf(claim)).confirmedRates).toHaveLength(2);
  });
});

describe('bindQuote', () => {
  it('binds while reserved, and again while payout_unknown, oldest first', async () => {
    const claim = await quotableClaim();
    const first = quoteOf();
    const second = quoteOf({ ratePaisePerUsdc: 8_299n });
    expect(await bind(claim, first)).toEqual(ok({ status: 'created' }));
    await apply(claim, 'submit_unknown');
    expect(await bind(claim, second)).toEqual(ok({ status: 'created' }));
    expect((await fxOf(claim)).quotes).toEqual([first, second]);
  });

  it('replays an identical bind, even after the claim moved on', async () => {
    const claim = await quotableClaim();
    const quote = quoteOf();
    valueOf(await bind(claim, quote));
    await fixtures.pay(claim);
    expect(await bind(claim, quote)).toEqual(ok({ status: 'replayed' }));
    expect((await fxOf(claim)).quotes).toEqual([quote]);
  });

  it.each([
    ['rate', { ratePaisePerUsdc: 1n }],
    ['target', { targetPaise: 1n }],
    ['creation time', { createdAt: 1 }],
    ['expiry', { expiresAt: 1_800_000_060_001 }],
  ] as const)('refuses the same quote id with another %s', async (_name, change) => {
    const claim = await quotableClaim();
    const quote = quoteOf();
    valueOf(await bind(claim, quote));
    expect(await bind(claim, { ...quote, ...change })).toEqual(
      err({ kind: 'FxConflict', claimId: claim.claimId, record: 'quote' }),
    );
    expect((await fxOf(claim)).quotes).toEqual([quote]);
  });

  it('refuses the identical quote on a second claim, one after the other', async () => {
    const [a, b] = [await quotableClaim(), await quotableClaim()];
    const quote = quoteOf();
    valueOf(await bind(a, quote));
    expect(await bind(b, quote)).toEqual(
      err({ kind: 'FxConflict', claimId: b.claimId, record: 'quote' }),
    );
    expect((await fxOf(b)).quotes).toEqual([]);
  });

  it('refuses a quote id another claim holds, also when both bind at once', async () => {
    const [a, b] = [await quotableClaim(), await quotableClaim()];
    const quote = quoteOf();
    const outcomes = await Promise.all([bind(a, quote), bind(b, quote)]);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.find((o) => !o.ok)).toMatchObject({
      error: { kind: 'FxConflict', record: 'quote' },
    });
    expect([...(await fxOf(a)).quotes, ...(await fxOf(b)).quotes]).toEqual([quote]);
  });

  it.each([
    ['requested', requestedClaim],
    ['paid', () => fixtures.paidClaim()],
    ['settled', () => fixtures.settledClaim()],
    ['failed', () => fixtures.failedClaim()],
  ] as const)('is refused while the claim is %s', async (state, make) => {
    const claim = await make();
    valueOf(await recordTerms(claim));
    expect(await bind(claim)).toEqual(
      err({ kind: 'FxStateRefused', claimId: claim.claimId, state }),
    );
    expect((await fxOf(claim)).quotes).toEqual([]);
  });

  it('is refused while the claim is in fx_hold', async () => {
    const claim = await heldClaim();
    expect(await bind(claim)).toEqual(
      err({ kind: 'FxStateRefused', claimId: claim.claimId, state: 'fx_hold' }),
    );
  });

  it('is refused without terms', async () => {
    const claim = await reservedClaim();
    expect(await bind(claim)).toEqual(err({ kind: 'FxTermsMissing', claimId: claim.claimId }));
  });

  it('waits for a partner_paid already in progress, then is refused', async () => {
    const claim = await quotableClaim();
    let outcome: Promise<unknown> | undefined;
    let settled = false;
    await inRawTransaction(pool, async (client) => {
      await holdClaimLock(client, claim.claimId);
      await client.query(ledgerQueries.insertClaimTransition, [
        claim.claimId,
        2,
        'reserved',
        'partner_paid',
        'paid',
        true,
        null,
      ]);
      outcome = bind(claim).finally(() => (settled = true));
      await delay(200);
      expect(settled).toBe(false);
    });
    expect(await outcome).toEqual(
      err({ kind: 'FxStateRefused', claimId: claim.claimId, state: 'paid' }),
    );
  });

  it('makes a concurrent partner_paid wait until the quote is bound', async () => {
    const claim = await quotableClaim();
    const inserting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    class PausedBindTx extends DelegatingTx {
      override async insertQuote(claimId: string, quote: BoundQuote) {
        inserting.resolve();
        await release.promise;
        return super.insertQuote(claimId, quote);
      }
    }
    const paused = createLedger({
      repo: wrapRepository(new PgLedgerRepository(pool), (tx: LedgerTx) => new PausedBindTx(tx)),
      newId: randomUUID,
    });
    const bound = paused.bindQuote({ claimId: claim.claimId, quote: quoteOf() });
    await inserting.promise;
    let paidDone = false;
    const paid = ledger
      .applyClaimEvent(claim.claimId, { type: 'partner_paid', receiptVerified: true })
      .finally(() => (paidDone = true));
    await delay(200);
    expect(paidDone).toBe(false);
    release.resolve();
    expect(await bound).toEqual(ok({ status: 'created' }));
    expect(valueOf(await paid).changed).toBe(true);
  });
});

const upper = (claim: ClaimFixture): ClaimFixture => ({
  ...claim,
  claimId: claim.claimId.toUpperCase(),
});
const mixed = (claim: ClaimFixture): ClaimFixture => ({
  ...claim,
  claimId: claim.claimId.slice(0, 18).toUpperCase() + claim.claimId.slice(18),
});

describe('a claim id in another letter case is the same claim', () => {
  it.each([
    ['upper', upper],
    ['mixed', mixed],
  ])('%s case replays every FX write', async (_name, respell) => {
    const claim = await quotableClaim();
    const quote = quoteOf();
    valueOf(await bind(claim, quote));
    await apply(claim, 'fx_hold');
    valueOf(await reconfirm(claim, 'k', 8_200n));
    const other = respell(claim);

    expect(await recordTerms(other)).toEqual(ok({ status: 'replayed' }));
    expect(await reconfirm(other, 'k', 8_200n)).toEqual(ok({ status: 'replayed', seq: 2 }));
    expect(await bind(other, quote)).toEqual(ok({ status: 'replayed' }));
    const { claimId, scope, currency, amount } = other;
    expect(await ledger.openClaim({ claimId, scope, currency, amount })).toEqual(
      ok({ status: 'replayed' }),
    );
  });

  it('takes the same claim lock', async () => {
    const claim = await reservedClaim();
    let outcome: Promise<unknown> | undefined;
    let settled = false;
    await inRawTransaction(pool, async (client) => {
      await holdClaimLock(client, claim.claimId);
      outcome = recordTerms(upper(claim)).finally(() => (settled = true));
      await delay(200);
      expect(settled).toBe(false);
    });
    expect(await outcome).toEqual(ok({ status: 'created' }));
  });
});

/** Valid calls with some fields overwritten, as an untyped caller might send them. */
const CLAIM_ID = '0b9d6c1e-4f3a-4a8e-9a51-1f2e3d4c5b6a';
const badTerms = (change: object, rate: object = {}) =>
  ledger.recordFxTerms(
    Object.assign(
      { claimId: CLAIM_ID, terms: Object.assign({ ...TERMS }, change), ratePaisePerUsdc: RATE },
      rate,
    ),
  );
const badQuote = (change: object) =>
  ledger.bindQuote({ claimId: CLAIM_ID, quote: Object.assign(quoteOf(), change) });

describe('FX inputs are validated', () => {
  it.each([
    ['zero rate', () => badTerms({}, { ratePaisePerUsdc: 0n })],
    ['rate as a JS number', () => badTerms({}, { ratePaisePerUsdc: 8_345 })],
    ['rate over bigint', () => badTerms({}, { ratePaisePerUsdc: 2n ** 63n })],
    ['empty policy id', () => badTerms({ policyId: '' })],
    ['policy version 0', () => badTerms({ policyVersion: 0 })],
    ['negative band', () => badTerms({ bandBps: -1 })],
    ['band over 100%', () => badTerms({ bandBps: 10_001 })],
    ['zero TTL', () => badTerms({ holdTtlMs: 0 })],
    ['zero target', () => badQuote({ targetPaise: 0n })],
    ['expiry not after creation', () => badQuote({ expiresAt: 1_800_000_000_000 })],
    ['fractional time', () => badQuote({ createdAt: 1.5 })],
    ['empty quote id', () => badQuote({ quoteId: '' })],
    [
      'empty idempotency key',
      () =>
        ledger.recordConfirmedRate({
          claimId: CLAIM_ID,
          idempotencyKey: '',
          ratePaisePerUsdc: RATE,
        }),
    ],
  ])('%s throws InvalidRequest', async (_name, call) => {
    await expect(call()).rejects.toBeInstanceOf(InvalidRequest);
  });
});

const insertTerms = (claimId: string, band = 100) =>
  pool.query(ledgerQueries.insertFxTerms, [claimId, 'p', 1, band, '1']);
const insertRate = (claimId: string, seq: number, key: string | null) =>
  pool.query(ledgerQueries.insertConfirmedRate, [claimId, seq, '1', key]);
const insertQuote = (claimId: string, id: string) =>
  pool.query(ledgerQueries.insertQuote, [claimId, id, '1', '1', '1', '2']);

const MAX_SAFE = '9007199254740991';
const OVER_SAFE = '9007199254740992';
const termsRow = (over: Partial<Record<'policy' | 'version' | 'band' | 'ttl', unknown>>) => {
  const row = { policy: 'p', version: 1, band: 0, ttl: '1', ...over };
  return async () => {
    const { claimId } = await requestedClaim();
    return pool.query(ledgerQueries.insertFxTerms, [
      claimId,
      row.policy,
      row.version,
      row.band,
      row.ttl,
    ]);
  };
};
const rateRow = (seq: number, rate: string, key: string | null) => async () => {
  const { claimId } = await quotableClaim();
  return pool.query(ledgerQueries.insertConfirmedRate, [claimId, seq, rate, key]);
};
const quoteRow = (
  over: Partial<Record<'id' | 'rate' | 'target' | 'created' | 'expires', string>>,
) => {
  return async () => {
    const row = { id: randomUUID(), rate: '1', target: '1', created: '1', expires: '2', ...over };
    const { claimId } = await quotableClaim();
    return pool.query(ledgerQueries.insertQuote, [
      claimId,
      row.id,
      row.rate,
      row.target,
      row.created,
      row.expires,
    ]);
  };
};

describe('database guards on the FX tables', { timeout: ATTACK_TEST_TIMEOUT_MS }, () => {
  const fxAttacks = attacks.mutations.filter((statement) =>
    /ledger\.claim_(fx_terms|confirmed_rates|quotes)/.test(statement),
  );

  it.each(fxAttacks)('rejects %s on a table that has rows', async (statement) => {
    valueOf(await bind(await quotableClaim()));
    const client = await pool.connect();
    try {
      await expect(attackWithTablesLocked(client, statement)).rejects.toThrow(/append-only/i);
    } finally {
      client.release();
    }
  });

  it.each([
    ['claim_fx_terms_policy_id_ck', termsRow({ policy: 'a b' })],
    ['claim_fx_terms_policy_version_ck', termsRow({ version: 0 })],
    ['claim_fx_terms_band_ck', termsRow({ band: -1 })],
    ['claim_fx_terms_band_ck', termsRow({ band: 10_001 })],
    ['claim_fx_terms_hold_ttl_ck', termsRow({ ttl: '0' })],
    ['claim_fx_terms_hold_ttl_ck', termsRow({ ttl: OVER_SAFE })],
    ['claim_confirmed_rates_seq_ck', rateRow(0, '1', 'k')],
    ['claim_confirmed_rates_rate_ck', rateRow(2, '0', 'k')],
    ['claim_confirmed_rates_key_first_ck', rateRow(2, '1', null)],
    ['claim_confirmed_rates_key_ck', rateRow(2, '1', '')],
    ['claim_confirmed_rates_key_ck', rateRow(2, '1', 'k'.repeat(201))],
    ['claim_quotes_quote_id_ck', quoteRow({ id: 'a b' })],
    ['claim_quotes_rate_ck', quoteRow({ rate: '0' })],
    ['claim_quotes_target_ck', quoteRow({ target: '0' })],
    ['claim_quotes_created_ck', quoteRow({ created: '0' })],
    ['claim_quotes_created_ck', quoteRow({ created: OVER_SAFE, expires: '9007199254740993' })],
    ['claim_quotes_expiry_ck', quoteRow({ expires: '1' })],
    ['claim_quotes_expiry_ck', quoteRow({ expires: OVER_SAFE })],
  ])('%s refuses a bad row', async (constraint, insert) => {
    await expect(insert()).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
  });

  it('the largest capped values are stored and read back exactly', async () => {
    const claim = await reservedClaim();
    const max = Number(MAX_SAFE);
    valueOf(await recordTerms(claim, { ...TERMS, holdTtlMs: max }));
    const quote = quoteOf({ createdAt: max - 1, expiresAt: max });
    valueOf(await bind(claim, quote));
    expect(await fxOf(claim)).toMatchObject({ terms: { holdTtlMs: max }, quotes: [quote] });
  });

  it('refuses terms for a claim that was never opened', async () => {
    await expect(insertTerms(randomUUID())).rejects.toMatchObject({
      code: FOREIGN_KEY_VIOLATION,
      constraint: 'claim_fx_terms_claim_fk',
    });
  });

  it('refuses a rate or a quote without terms', async () => {
    const { claimId } = await requestedClaim();
    await expect(insertRate(claimId, 1, null)).rejects.toMatchObject({
      constraint: 'claim_confirmed_rates_terms_fk',
    });
    await expect(insertQuote(claimId, randomUUID())).rejects.toMatchObject({
      constraint: 'claim_quotes_terms_fk',
    });
  });

  it('holds one row per identity', async () => {
    const claim = await heldClaim();
    const { claimId } = claim;
    valueOf(await reconfirm(claim, 'k', 8_200n));
    await expect(insertTerms(claimId)).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: 'claim_fx_terms_pkey',
    });
    await expect(insertRate(claimId, 2, 'new')).rejects.toMatchObject({
      constraint: 'claim_confirmed_rates_pkey',
    });
    await expect(insertRate(claimId, 3, 'k')).rejects.toMatchObject({
      constraint: 'claim_confirmed_rates_claim_key_uq',
    });
  });
});
