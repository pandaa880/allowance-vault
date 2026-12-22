// A13: two paid claims, one of which the partner paid with a different amount. The report names
// that claim, and `--apply` settles only the other one.
import { randomUUID } from 'node:crypto';
import { createPgLedger, createPgLedgerReader, type createPgPool } from '@allowance-vault/ledger';
import {
  createMockPartner,
  MockPartnerClient,
  type FetchLike,
} from '@allowance-vault/mock-partner';
import { reconcileAndAct, type Run } from './application/apply-actions.js';
import { createHttpStatementSource } from './infrastructure/http-statement-source.js';

const AMOUNT = 1_234_567n;
const AROUND_MS = 60_000;

export interface Demo {
  readonly matching: string;
  readonly mismatched: string;
  readonly before: Run;
  readonly applied: Run;
}

/** Writes demo claims to the ledger behind `pool`, which must be migrated. Use a test database. */
export async function runDemo(pool: ReturnType<typeof createPgPool>): Promise<Demo> {
  const ledger = createPgLedger(pool);
  const partner = createMockPartner({ mode: 'strong', newPayoutId: () => `po_${randomUUID()}` });
  const fetch: FetchLike = async (url, init) => partner.app.fetch(new Request(url, init));
  const client = new MockPartnerClient({
    baseUrl: 'http://partner.test',
    timeoutMs: 5_000,
    fetch,
  });
  const window = { from: Date.now() - AROUND_MS, to: Date.now() + AROUND_MS };

  /** A claim booked as paid for `AMOUNT`, while the partner was asked to pay `partnerAmount`. */
  const paidClaim = async (partnerAmount: bigint): Promise<string> => {
    const claimId = randomUUID();
    const scope = `demo-${claimId}`;
    const record = { claimId, scope, currency: 'USDC', amount: AMOUNT } as const;
    const posting = (key: string) => ({ ...record, idempotencyKey: key });
    await ledger.fundAllowance({ ...posting(randomUUID()), amount: 10_000_000n });
    await ledger.openClaim(record);
    await ledger.reserveClaim(posting(`reserve:${claimId}`));
    await ledger.applyClaimEvent(claimId, { type: 'reserved' });
    const paid = await client.submit({
      idempotencyKey: `payout:${claimId}`,
      amount: partnerAmount.toString(),
      currency: 'USDC',
      reference: claimId,
    });
    if (!paid.ok) throw new Error(`demo payout failed: ${paid.error.kind}`);
    await ledger.settleClaim(posting(`settle:${claimId}:${paid.value.payoutId}`));
    await ledger.applyClaimEvent(claimId, { type: 'partner_paid', receiptVerified: true });
    return claimId;
  };

  const matching = await paidClaim(AMOUNT);
  const mismatched = await paidClaim(AMOUNT + 1n);
  const run = (apply: boolean): Promise<Run> =>
    reconcileAndAct(
      {
        source: createHttpStatementSource({ baseUrl: 'http://partner.test', fetch }),
        reader: createPgLedgerReader(pool),
        // A clock past the window, so it counts as closed without waiting.
        now: () => window.to + AROUND_MS,
        ledgerWriter: ledger,
        startReversal: async () => {
          throw new Error('the demo has no reversal');
        },
      },
      window,
      { apply },
    );
  return { matching, mismatched, before: await run(false), applied: await run(true) };
}
