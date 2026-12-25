import { randomUUID } from 'node:crypto';
import * as fc from 'fast-check';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvalidRequest } from '../../src/domain/errors.js';
import {
  createPgLedger,
  createPgLedgerReader,
  createPgPool,
  migrate,
  type Ledger,
} from '../../src/index.js';
import { databaseUrl } from '../support/db.js';

let pool: Pool;
let ledger: Ledger;

beforeAll(async () => {
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
});
afterAll(async () => {
  await pool.end();
});

const newScope = (): string => `allowance-${randomUUID()}:p0`;
const raise = (scope: string, total: bigint) =>
  ledger.raiseFunding({ scope, currency: 'USDC', total });
const funded = async (scope: string): Promise<bigint> =>
  (await ledger.periodSummary(scope)).authorized;

async function reservedClaim(scope: string, amount: bigint) {
  const claim = { claimId: randomUUID(), scope, currency: 'USDC', amount } as const;
  await ledger.openClaim(claim);
  const reserved = await ledger.reserveClaim({ ...claim, idempotencyKey: randomUUID() });
  expect(reserved.ok).toBe(true);
  await ledger.applyClaimEvent(claim.claimId, { type: 'reserved' });
  return claim;
}

describe('raiseFunding', () => {
  it('raises to the total, then does nothing for the same or a lower one', async () => {
    const scope = newScope();

    expect(await raise(scope, 500n)).toEqual({ ok: true, value: { status: 'raised' } });
    expect(await raise(scope, 500n)).toEqual({ ok: true, value: { status: 'unchanged' } });
    expect(await raise(scope, 200n)).toEqual({ ok: true, value: { status: 'unchanged' } });
    expect(await funded(scope)).toBe(500n);

    await raise(scope, 800n);
    expect(await funded(scope)).toBe(800n);
  });

  it('tells how much of a claim is still set aside', async () => {
    const scope = newScope();
    await raise(scope, 500n);
    const held = createPgLedgerReader(pool);
    const claim = await reservedClaim(scope, 120n);

    expect(await held.claimReserve(claim.claimId)).toBe(120n);
    await ledger.releaseClaim({ ...claim, idempotencyKey: randomUUID() });
    expect(await held.claimReserve(claim.claimId)).toBe(0n);
    expect(await held.claimReserve(randomUUID())).toBe(0n);
  });

  it('counts funding made under another key', async () => {
    const scope = newScope();
    await ledger.fundAllowance({
      idempotencyKey: randomUUID(),
      scope,
      currency: 'USDC',
      amount: 300n,
    });

    await raise(scope, 500n);

    expect(await funded(scope)).toBe(500n);
  });

  it('ends at the higher total when two callers race', async () => {
    for (let round = 0; round < 10; round += 1) {
      const scope = newScope();
      await Promise.all([raise(scope, 700n), raise(scope, 900n), raise(scope, 700n)]);
      expect(await funded(scope)).toBe(900n);
    }
  });

  it('counts funding only, not releases or refunds', async () => {
    const scope = newScope();
    await raise(scope, 1000n);
    const released = await reservedClaim(scope, 100n);
    await ledger.releaseClaim({ ...released, idempotencyKey: randomUUID() });
    const refunded = await reservedClaim(scope, 250n);
    await ledger.applyClaimEvent(refunded.claimId, {
      type: 'partner_paid',
      receiptVerified: false,
    });
    await ledger.settleClaim({ ...refunded, idempotencyKey: randomUUID() });
    await ledger.reverseClaim({
      claimId: refunded.claimId,
      partnerPayoutId: 'po_1',
      currentScope: scope,
      adjustmentReason: 'bank_return',
    });

    expect(await raise(scope, 1000n)).toEqual({ ok: true, value: { status: 'unchanged' } });
    expect(await funded(scope)).toBe(1000n);
  });

  it('refuses a scope that holds another currency', async () => {
    const scope = newScope();
    await raise(scope, 10n);

    expect(await ledger.raiseFunding({ scope, currency: 'INR', total: 20n })).toEqual({
      ok: false,
      error: { kind: 'CurrencyMismatch', currency: 'INR' },
    });
  });

  it.each([
    ['equal to', 10n],
    ['lower than', 4n],
  ])('refuses another currency with a total %s what is funded', async (_how, total) => {
    const scope = newScope();
    await raise(scope, 10n);

    expect(await ledger.raiseFunding({ scope, currency: 'INR', total })).toEqual({
      ok: false,
      error: { kind: 'CurrencyMismatch', currency: 'INR' },
    });
    expect(await funded(scope)).toBe(10n);
  });

  it.each([0n, -1n, 2n ** 63n])('rejects a total of %s', async (total) => {
    await expect(raise(newScope(), total)).rejects.toThrow(InvalidRequest);
  });

  it('keeps its key prefix to itself', async () => {
    const scope = newScope();
    await expect(
      ledger.fundAllowance({
        idempotencyKey: `raise:${scope}:5`,
        scope,
        currency: 'USDC',
        amount: 1n,
      }),
    ).rejects.toThrow(InvalidRequest);
  });

  it('funds exactly the highest total seen, in any order and overlap', async () => {
    const totals = fc.array(fc.bigInt({ min: 1n, max: 1_000_000n }), {
      minLength: 1,
      maxLength: 4,
    });
    await fc.assert(
      fc.asyncProperty(fc.array(totals, { minLength: 1, maxLength: 4 }), async (rounds) => {
        const scope = newScope();
        let highest = 0n;
        for (const round of rounds) {
          await Promise.all(round.map((total) => raise(scope, total)));
          for (const total of round) highest = total > highest ? total : highest;
          expect(await funded(scope)).toBe(highest);
        }
      }),
      { numRuns: 30 },
    );
  }, 60_000);
});
