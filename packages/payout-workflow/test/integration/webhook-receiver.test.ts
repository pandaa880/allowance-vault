import { randomUUID } from 'node:crypto';
import { createPgLedger, createPgPool, migrate, type Ledger } from '@allowance-vault/ledger';
import { generateWebhookSecret, type Payout } from '@allowance-vault/mock-partner';
import {
  Connection,
  ServiceError,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
  WorkflowClient,
} from '@temporalio/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createWebhookReceiver,
  type PartnerEvent,
  type WebhookAlertKind,
} from '../../src/index.js';
import { payoutWorkflowId, reversalWorkflowId } from '../../src/infrastructure/temporal.js';
import { databaseUrl } from '../support/harness.js';
import {
  failedPayout,
  paidPayout,
  reversedPayout,
  signedBody,
  signedWebhook,
  type SignedWebhook,
} from '../support/webhook.js';

// W1-W8 (verify + acknowledgement) and S4, S5 (paid/failed vs claim status) against the receiver,
// with a real ledger but a fake Temporal client. The cases that need a running workflow (S1-S3,
// S6, S7) are in `webhook-payout.test.ts`.

let pool: ReturnType<typeof createPgPool>;
let ledger: Ledger;
const secret = generateWebhookSecret();

beforeAll(async () => {
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
});

afterAll(async () => {
  await pool?.end();
});

interface Claim {
  readonly claimId: string;
  readonly scope: string;
  readonly currency: 'USDC';
  readonly amount: bigint;
}

const AMOUNT = 1_234_567n;

async function opened(amount = AMOUNT): Promise<Claim> {
  const scope = `period-${randomUUID()}`;
  const funded = await ledger.fundAllowance({
    idempotencyKey: randomUUID(),
    scope,
    currency: 'USDC',
    amount: 10_000_000n,
  });
  if (!funded.ok) throw new Error(`fund failed: ${funded.error.kind}`);
  const claimId = randomUUID();
  const openedClaim = await ledger.openClaim({ claimId, scope, currency: 'USDC', amount });
  if (!openedClaim.ok) throw new Error(`open failed: ${openedClaim.error.kind}`);
  return { claimId, scope, currency: 'USDC', amount };
}

async function reserved(claim: Claim): Promise<void> {
  await ledger.reserveClaim({ ...claim, idempotencyKey: randomUUID() });
  await ledger.applyClaimEvent(claim.claimId, { type: 'reserved' });
}

async function paidUnverified(claim: Claim): Promise<void> {
  await reserved(claim);
  await ledger.applyClaimEvent(claim.claimId, { type: 'partner_paid', receiptVerified: false });
  await ledger.settleClaim({ ...claim, idempotencyKey: randomUUID() });
}

async function paidVerified(claim: Claim): Promise<void> {
  await reserved(claim);
  await ledger.applyClaimEvent(claim.claimId, { type: 'partner_paid', receiptVerified: true });
  await ledger.settleClaim({ ...claim, idempotencyKey: randomUUID() });
}

async function failed(claim: Claim): Promise<void> {
  await reserved(claim);
  await ledger.applyClaimEvent(claim.claimId, { type: 'partner_failed' });
  await ledger.releaseClaim({ ...claim, idempotencyKey: randomUUID() });
}

interface Behavior {
  signal?: (workflowId: string, event: PartnerEvent) => Promise<void>;
  start?: (workflowId: string) => Promise<void>;
}

interface Harness {
  readonly app: ReturnType<typeof createWebhookReceiver>;
  readonly signals: { workflowId: string; event: PartnerEvent }[];
  readonly starts: { workflowId: string; args: unknown }[];
  readonly alerts: { kind: WebhookAlertKind; ids: Record<string, string | undefined> }[];
}

function harness(behavior: Behavior = {}, claims: Ledger = ledger): Harness {
  const signals: Harness['signals'] = [];
  const starts: Harness['starts'] = [];
  const alerts: Harness['alerts'] = [];
  // A real client on a lazy connection (never dialled), with the two calls the receiver makes faked.
  const client = new WorkflowClient({ connection: Connection.lazy() });
  const workflows: WorkflowClient = Object.assign(client, {
    getHandle: (workflowId: string) => ({
      signal: async (_definition: unknown, event: PartnerEvent) => {
        signals.push({ workflowId, event });
        await behavior.signal?.(workflowId, event);
      },
    }),
    start: async (_definition: unknown, options: { workflowId: string; args: unknown }) => {
      starts.push({ workflowId: options.workflowId, args: options.args });
      await behavior.start?.(options.workflowId);
    },
  });
  const app = createWebhookReceiver({
    secret,
    ledger: claims,
    workflows,
    alert: (kind, ids) => alerts.push({ kind, ids }),
  });
  return { app, signals, starts, alerts };
}

async function post(
  app: ReturnType<typeof createWebhookReceiver>,
  signed: SignedWebhook,
  overrides?: { body?: string; headers?: Record<string, string> },
): Promise<Response> {
  return app.request('/webhooks/partner', {
    method: 'POST',
    body: overrides?.body ?? signed.body,
    headers: { ...signed.headers, ...overrides?.headers },
  });
}

const statusOf = async (claimId: string) => await ledger.claimStatus(claimId);

const FIVE_MINUTES_AND_A_SECOND = 5 * 60_000 + 1_000;

/** A reserved claim and a correctly signed `paid` webhook for it: only tampering can refuse it. */
async function reservedWithPaidWebhook(timestampMs = Date.now()) {
  const claim = await opened();
  await reserved(claim);
  const payout = paidPayout(claim.claimId, claim.amount.toString());
  return { claim, payout, signed: signedWebhook(secret, payout, timestampMs) };
}

async function expectUntouched(h: Harness, claim: Claim): Promise<void> {
  expect(h.signals).toEqual([]);
  expect(h.starts).toEqual([]);
  expect(await statusOf(claim.claimId)).toMatchObject({
    value: { status: { state: 'reserved' }, seq: 1 },
  });
  expect(await ledger.periodSummary(claim.scope)).toMatchObject({
    reserved: claim.amount,
    released: 0n,
    refunded: 0n,
    restored: 0n,
  });
}

describe('webhook receiver: verification', () => {
  it('W1 missing headers, wrong secret or one changed byte: 401, nothing happens', async () => {
    const h = harness();
    const { claim, payout, signed } = await reservedWithPaidWebhook();

    const unsigned = await h.app.request('/webhooks/partner', {
      method: 'POST',
      body: signed.body,
      headers: { 'content-type': 'application/json' },
    });
    const wrongSecret = await post(h.app, signedWebhook(generateWebhookSecret(), payout));
    const changed = await post(h.app, signed, { body: signed.body.replace('po_', 'pO_') });

    expect([unsigned.status, wrongSecret.status, changed.status]).toEqual([401, 401, 401]);
    await expectUntouched(h, claim);
  });

  it('W2 a timestamp 5 minutes and 1 second old, or as far ahead: 401', async () => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const h = harness();
    const old = await reservedWithPaidWebhook(now - FIVE_MINUTES_AND_A_SECOND);
    const ahead = await reservedWithPaidWebhook(now + FIVE_MINUTES_AND_A_SECOND);

    // Only the clock is frozen, so the one-second margin cannot drift while the test runs.
    vi.useFakeTimers({ toFake: ['Date'], now });
    try {
      expect((await post(h.app, old.signed)).status).toBe(401);
      expect((await post(h.app, ahead.signed)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
    await expectUntouched(h, old.claim);
    await expectUntouched(h, ahead.claim);
  });

  it('W3 a valid signature over a body that fails the schema: 400', async () => {
    const h = harness();
    const signed = signedBody(secret, JSON.stringify({ type: 'payout.paid', data: {} }));
    const response = await post(h.app, signed);
    expect(response.status).toBe(400);
    expect(h.signals).toEqual([]);
    expect(h.starts).toEqual([]);
  });

  it('W4 a streamed body with no Content-Length stops being read past 64 KiB', async () => {
    const h = harness();
    const chunk = new Uint8Array(16 * 1024);
    let read = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (read >= 100 * chunk.length) return controller.close();
          read += chunk.length;
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 },
    );
    // A stream body needs `duplex: 'half'`.
    const init = { method: 'POST', body, duplex: 'half' as const };

    const response = await h.app.request('/webhooks/partner', init);

    expect(response.status).toBe(413);
    expect(await response.text()).toBe('');
    expect(read).toBeLessThanOrEqual(64 * 1024 + 2 * chunk.length);
  });

  it('W4 a body over 64 KiB: 413 before verification', async () => {
    const h = harness();
    const response = await h.app.request('/webhooks/partner', {
      method: 'POST',
      body: 'x'.repeat(65 * 1024),
      headers: { 'content-type': 'application/json' },
    });
    expect(response.status).toBe(413);
    expect(h.alerts).toEqual([]);
  });
});

const temporalDown = async (): Promise<void> => {
  throw new ServiceError('temporal down');
};

describe('webhook receiver: dependencies down and secrecy', () => {
  it('W7 an unreachable ledger: 5xx', async () => {
    // Nothing listens on port 1.
    const downPool = createPgPool('postgres://vault:vault@127.0.0.1:1/vault_test');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const h = harness({}, createPgLedger(downPool));
      const signed = signedWebhook(secret, paidPayout(randomUUID(), AMOUNT.toString()));
      const response = await post(h.app, signed);
      expect(response.status).toBe(500);
      expect(await response.text()).toBe('');
      expect(logged.mock.calls).toEqual([['webhook_internal_error']]);
      expect(h.signals).toEqual([]);
      expect(h.starts).toEqual([]);
    } finally {
      logged.mockRestore();
      await downPool.end();
    }
  });

  it('W7 Temporal unavailable, on a signal or on a reversal start: 5xx', async () => {
    const h = harness({ signal: temporalDown, start: temporalDown });
    const { claim, signed } = await reservedWithPaidWebhook();
    const reversal = reversedPayout(claim.claimId, claim.amount.toString(), 'bank_return');

    expect((await post(h.app, signed)).status).toBe(502);
    expect((await post(h.app, signedWebhook(secret, reversal))).status).toBe(502);
    expect(h.alerts).toEqual([]);
  });

  it('refuses to start with a bad timing value or webhook secret', () => {
    const workflows = new WorkflowClient({ connection: Connection.lazy() });
    const deps = { secret, ledger, workflows };
    expect(() => createWebhookReceiver({ ...deps, timing: { pollIntervalMs: 0 } })).toThrow(
      RangeError,
    );
    expect(() => createWebhookReceiver({ ...deps, secret: 'not-a-secret' })).toThrow(/secret/i);
  });

  it('W8 refusal responses and alert arguments hold no secret, signature or body', async () => {
    const h = harness();
    const marker = 'po_w8_body_marker';
    const unknown = paidPayout(randomUUID(), AMOUNT.toString(), marker);
    const valid = signedWebhook(secret, unknown);
    const invalid = signedBody(secret, JSON.stringify({ type: 'payout.paid', data: { marker } }));
    const forged = signedWebhook(generateWebhookSecret(), unknown);
    const stale = signedWebhook(secret, unknown, Date.now() - FIVE_MINUTES_AND_A_SECOND);
    const oversized = { body: marker.repeat(5_000), headers: valid.headers };

    const refused = [forged, stale, invalid, oversized];
    const responses = await Promise.all(refused.map((signed) => post(h.app, signed)));
    expect(responses.map((r) => r.status)).toEqual([401, 401, 400, 413]);
    // An acknowledged but alerted delivery: the alert names ids only.
    expect((await post(h.app, valid)).status).toBe(200);
    expect(h.alerts).toHaveLength(1);

    const secrets = [secret, ...[...refused, valid].map((s) => s.headers['webhook-signature'])];
    const bodies = [...refused, valid].map((s) => s.body);
    for (const response of responses) {
      const exposed = JSON.stringify([...response.headers]) + (await response.text());
      for (const value of [...secrets, ...bodies, marker]) expect(exposed).not.toContain(value);
    }
    // The alert's `payoutId` is an id, so the marker may appear there; the body and keys may not.
    const alerted = JSON.stringify(h.alerts);
    for (const value of [...secrets, ...bodies]) expect(alerted).not.toContain(value);
  });
});

describe('webhook receiver: acknowledgement, nothing written', () => {
  it('W5 a reference that is not a claim id: 200 + alert, nothing written', async () => {
    const h = harness();
    const payout: Payout = paidPayout('not-a-uuid', AMOUNT.toString(), 'po_w6');
    const response = await post(h.app, signedWebhook(secret, payout));
    expect(response.status).toBe(200);
    expect(h.alerts).toEqual([{ kind: 'not_claim_id', ids: { payoutId: 'po_w6' } }]);
    expect(h.signals).toEqual([]);
    expect(h.starts).toEqual([]);
  });

  it('W5 an unknown claim: 200 + alert, nothing written', async () => {
    const h = harness();
    const claimId = randomUUID();
    const response = await post(
      h.app,
      signedWebhook(secret, paidPayout(claimId, AMOUNT.toString())),
    );
    expect(response.status).toBe(200);
    expect(h.alerts).toEqual([
      { kind: 'unknown_claim', ids: { claimId, payoutId: 'po_webhook_1' } },
    ]);
    expect(h.signals).toEqual([]);
    expect(h.starts).toEqual([]);
  });

  it('W6 amount or currency mismatch: 200 + alert, nothing written', async () => {
    const claim = await paidUnverifiedClaim();
    const amountH = harness();
    const badAmount = await post(
      amountH.app,
      signedWebhook(secret, paidPayout(claim.claimId, (claim.amount + 1n).toString())),
    );
    expect(badAmount.status).toBe(200);
    expect(amountH.alerts).toEqual([
      { kind: 'amount_mismatch', ids: { claimId: claim.claimId, payoutId: 'po_webhook_1' } },
    ]);
    expect(amountH.signals).toEqual([]);
    expect(amountH.starts).toEqual([]);

    const currencyH = harness();
    const badCurrency = await post(
      currencyH.app,
      signedWebhook(
        secret,
        paidPayout(claim.claimId, claim.amount.toString(), 'po_webhook_1', 'INR'),
      ),
    );
    expect(badCurrency.status).toBe(200);
    expect(currencyH.alerts).toEqual([
      { kind: 'currency_mismatch', ids: { claimId: claim.claimId, payoutId: 'po_webhook_1' } },
    ]);
    expect(currencyH.signals).toEqual([]);
    expect(currencyH.starts).toEqual([]);

    // The claim is untouched by either webhook.
    const status = await statusOf(claim.claimId);
    expect(status.ok && status.value.status).toEqual({ state: 'paid', receiptVerified: false });
  });
});

describe('webhook receiver: paid/failed by claim status', () => {
  it('a paid webhook for a reserved claim is signalled, then 503', async () => {
    const claim = await opened();
    await reserved(claim);
    const h = harness();
    const response = await post(
      h.app,
      signedWebhook(secret, paidPayout(claim.claimId, claim.amount.toString(), 'po_s1')),
    );
    expect(response.status).toBe(503);
    expect(h.signals).toEqual([
      { workflowId: payoutWorkflowId(claim.claimId), event: { kind: 'paid', payoutId: 'po_s1' } },
    ]);
    expect(h.alerts).toEqual([]);
  });

  it('S4 a paid webhook after the poll settled upgrades an unverified paid claim to a verified receipt (200)', async () => {
    const claim = await opened();
    await paidUnverified(claim);
    const before = await ledger.periodSummary(claim.scope);
    const h = harness();
    const response = await post(
      h.app,
      signedWebhook(secret, paidPayout(claim.claimId, claim.amount.toString(), 'po_s2')),
    );
    expect(response.status).toBe(200);
    const status = await statusOf(claim.claimId);
    expect(status.ok && status.value.status).toEqual({ state: 'paid', receiptVerified: true });
    // No new posting: the upgrade is a status change only.
    expect(await ledger.periodSummary(claim.scope)).toEqual(before);
    expect(h.alerts).toEqual([]);
    expect(h.signals).toEqual([]);
  });

  it('a paid webhook for an already verified claim changes nothing (200)', async () => {
    const claim = await opened();
    await paidVerified(claim);
    const h = harness();
    const before = await statusOf(claim.claimId);
    const response = await post(
      h.app,
      signedWebhook(secret, paidPayout(claim.claimId, claim.amount.toString(), 'po_s3')),
    );
    expect(response.status).toBe(200);
    expect(await statusOf(claim.claimId)).toEqual(before);
    expect(h.alerts).toEqual([]);
  });

  it('a failed webhook for a reserved claim is signalled, then 503', async () => {
    const claim = await opened();
    await reserved(claim);
    const h = harness();
    const response = await post(
      h.app,
      signedWebhook(secret, failedPayout(claim.claimId, claim.amount.toString(), 'po_s4')),
    );
    expect(response.status).toBe(503);
    expect(h.signals).toEqual([
      { workflowId: payoutWorkflowId(claim.claimId), event: { kind: 'failed', payoutId: 'po_s4' } },
    ]);
  });

  it('a failed webhook for a paid claim is a contradiction: 200 + alert, nothing written', async () => {
    const claim = await opened();
    await paidVerified(claim);
    const h = harness();
    const before = await statusOf(claim.claimId);
    const response = await post(
      h.app,
      signedWebhook(secret, failedPayout(claim.claimId, claim.amount.toString(), 'po_s5')),
    );
    expect(response.status).toBe(200);
    expect(h.alerts).toEqual([
      { kind: 'contradicts_status', ids: { claimId: claim.claimId, payoutId: 'po_s5' } },
    ]);
    expect(await statusOf(claim.claimId)).toEqual(before);
    expect(h.signals).toEqual([]);
  });

  it('S5 a paid webhook for a failed claim is a contradiction: 200 + alert, nothing written', async () => {
    const claim = await opened();
    await failed(claim);
    const h = harness();
    const before = await statusOf(claim.claimId);
    const response = await post(
      h.app,
      signedWebhook(secret, paidPayout(claim.claimId, claim.amount.toString(), 'po_s6')),
    );
    expect(response.status).toBe(200);
    expect(h.alerts).toEqual([
      { kind: 'contradicts_status', ids: { claimId: claim.claimId, payoutId: 'po_s6' } },
    ]);
    expect(await statusOf(claim.claimId)).toEqual(before);
    expect(h.signals).toEqual([]);
  });

  it('a signal to a missing workflow alerts and still returns 503', async () => {
    const claim = await opened();
    await reserved(claim);
    const h = harness({
      signal: async () => {
        throw new WorkflowNotFoundError('gone', payoutWorkflowId(claim.claimId), undefined);
      },
    });
    const response = await post(
      h.app,
      signedWebhook(secret, paidPayout(claim.claimId, claim.amount.toString(), 'po_s7')),
    );
    expect(response.status).toBe(503);
    expect(h.alerts).toEqual([
      { kind: 'workflow_not_running', ids: { claimId: claim.claimId, payoutId: 'po_s7' } },
    ]);
  });

  it('a failed webhook for a claim that failed for another reason: 200 + alert, nothing written', async () => {
    const claim = await opened();
    await ledger.applyClaimEvent(claim.claimId, { type: 'reserve_refused' });
    const h = harness();
    const before = await statusOf(claim.claimId);
    expect(before).toMatchObject({ value: { status: { reason: 'reserve_refused' } } });
    const summary = await ledger.periodSummary(claim.scope);

    const response = await post(
      h.app,
      signedWebhook(secret, failedPayout(claim.claimId, claim.amount.toString(), 'po_reason')),
    );

    expect(response.status).toBe(200);
    expect(h.alerts).toEqual([
      { kind: 'contradicts_status', ids: { claimId: claim.claimId, payoutId: 'po_reason' } },
    ]);
    expect(await statusOf(claim.claimId)).toEqual(before);
    expect(await ledger.periodSummary(claim.scope)).toEqual(summary);
    expect(h.signals).toEqual([]);
  });
});

async function settled(claim: Claim): Promise<void> {
  await paidVerified(claim);
  await ledger.applyClaimEvent(claim.claimId, { type: 'reconciled' });
}
async function reversed(claim: Claim): Promise<void> {
  await paidVerified(claim);
  await ledger.reverseClaim({
    claimId: claim.claimId,
    partnerPayoutId: 'po_row',
    currentScope: claim.scope,
    adjustmentReason: 'bank_return',
  });
}
async function fxDeclined(claim: Claim): Promise<void> {
  await reserved(claim);
  await ledger.applyClaimEvent(claim.claimId, { type: 'fx_hold' });
  await ledger.applyClaimEvent(claim.claimId, { type: 'fx_declined' });
}
async function endedOnChain(claim: Claim): Promise<void> {
  await reserved(claim);
  await ledger.applyClaimEvent(claim.claimId, { type: 'ended_on_chain' });
}

describe('webhook receiver: the rest of the status table', () => {
  it.each([
    { from: 'settled', arrange: settled, payout: paidPayout, contradicts: false },
    { from: 'settled', arrange: settled, payout: failedPayout, contradicts: true },
    { from: 'reversed', arrange: reversed, payout: failedPayout, contradicts: true },
    { from: 'paid, unverified', arrange: paidUnverified, payout: failedPayout, contradicts: true },
    { from: 'failed (fx_declined)', arrange: fxDeclined, payout: failedPayout, contradicts: true },
    {
      from: 'failed (ended_on_chain)',
      arrange: endedOnChain,
      payout: paidPayout,
      contradicts: true,
    },
    {
      from: 'failed (ended_on_chain)',
      arrange: endedOnChain,
      payout: failedPayout,
      contradicts: false,
    },
  ])('$from claim, $payout.name event: nothing written', async (row) => {
    const claim = await opened();
    await row.arrange(claim);
    const before = await statusOf(claim.claimId);
    const h = harness();

    const payout = row.payout(claim.claimId, claim.amount.toString(), 'po_row');
    const response = await post(h.app, signedWebhook(secret, payout));

    expect(response.status).toBe(200);
    expect(h.alerts.map((a) => a.kind)).toEqual(row.contradicts ? ['contradicts_status'] : []);
    expect(await statusOf(claim.claimId)).toEqual(before);
    expect(h.signals).toEqual([]);
  });

  it('an uppercased reference acts on the claim under its stored id', async () => {
    const claim = await opened();
    await reserved(claim);
    const h = harness();
    const shouted = claim.claimId.toUpperCase();
    const amount = claim.amount.toString();

    await post(h.app, signedWebhook(secret, paidPayout(shouted, amount, 'po_upper')));
    await post(
      h.app,
      signedWebhook(secret, reversedPayout(shouted, amount, 'bank_return', 'po_upper')),
    );

    expect(h.signals.map((s) => s.workflowId)).toEqual([payoutWorkflowId(claim.claimId)]);
    expect(h.starts.map((s) => s.args)).toEqual([
      [{ claimId: claim.claimId, payoutId: 'po_upper', reason: 'bank_return' }],
    ]);
  });

  it('a workflow that finished since the status read is not reported as missing', async () => {
    const claim = await opened();
    await reserved(claim);
    const h = harness({
      // The workflow books the payout and closes just before the signal reaches it.
      signal: async (workflowId) => {
        await ledger.applyClaimEvent(claim.claimId, {
          type: 'partner_paid',
          receiptVerified: false,
        });
        throw new WorkflowNotFoundError('completed', workflowId, undefined);
      },
    });

    const response = await post(
      h.app,
      signedWebhook(secret, paidPayout(claim.claimId, claim.amount.toString(), 'po_done')),
    );

    expect(response.status).toBe(200);
    expect(h.alerts).toEqual([]);
    expect(await statusOf(claim.claimId)).toMatchObject({
      value: { status: { state: 'paid', receiptVerified: true } },
    });
  });

  it('the default alert logs only the kind and ids', async () => {
    const app = createWebhookReceiver({
      secret,
      ledger,
      workflows: new WorkflowClient({ connection: Connection.lazy() }),
    });
    const claimId = randomUUID();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const payout = paidPayout(claimId, AMOUNT.toString(), 'po_log');
      expect((await post(app, signedWebhook(secret, payout))).status).toBe(200);
      expect(logged.mock.calls).toEqual([['unknown_claim', { claimId, payoutId: 'po_log' }]]);
    } finally {
      logged.mockRestore();
    }
  });
});

describe('webhook receiver: reversals', () => {
  it('R-start starts reversalWorkflow idempotently keyed by payout id (200)', async () => {
    const claim = await opened();
    const h = harness();
    const payoutId = 'po_r1';
    const response = await post(
      h.app,
      signedWebhook(
        secret,
        reversedPayout(claim.claimId, claim.amount.toString(), 'bank_return', payoutId),
      ),
    );
    expect(response.status).toBe(200);
    expect(h.starts).toEqual([
      {
        workflowId: reversalWorkflowId(payoutId),
        args: [{ claimId: claim.claimId, payoutId, reason: 'bank_return' }],
      },
    ]);
  });

  it('R-already-started: a duplicate start is still 200', async () => {
    const claim = await opened();
    const h = harness({
      start: async () => {
        throw new WorkflowExecutionAlreadyStartedError('running', 'wf-id', 'reversalWorkflow');
      },
    });
    const response = await post(
      h.app,
      signedWebhook(
        secret,
        reversedPayout(claim.claimId, claim.amount.toString(), 'other', 'po_r2'),
      ),
    );
    expect(response.status).toBe(200);
  });

  it('R-not-claim-id reversed: 200 + alert, no workflow started', async () => {
    const h = harness();
    const response = await post(
      h.app,
      signedWebhook(
        secret,
        reversedPayout('not-a-uuid', AMOUNT.toString(), 'bank_return', 'po_r3'),
      ),
    );
    expect(response.status).toBe(200);
    expect(h.alerts).toEqual([{ kind: 'not_claim_id', ids: { payoutId: 'po_r3' } }]);
    expect(h.starts).toEqual([]);
  });

  it('R-unknown-claim reversed: 200 + alert, no workflow started', async () => {
    const h = harness();
    const claimId = randomUUID();
    const response = await post(
      h.app,
      signedWebhook(secret, reversedPayout(claimId, AMOUNT.toString(), 'bank_return', 'po_r4')),
    );
    expect(response.status).toBe(200);
    expect(h.alerts).toEqual([{ kind: 'unknown_claim', ids: { claimId, payoutId: 'po_r4' } }]);
    expect(h.starts).toEqual([]);
  });

  it('R-mismatch reversed: 200 + alert, no workflow started', async () => {
    const claim = await opened();
    const h = harness();
    const response = await post(
      h.app,
      signedWebhook(
        secret,
        reversedPayout(claim.claimId, (claim.amount + 1n).toString(), 'bank_return', 'po_r5'),
      ),
    );
    expect(response.status).toBe(200);
    expect(h.alerts).toEqual([
      { kind: 'amount_mismatch', ids: { claimId: claim.claimId, payoutId: 'po_r5' } },
    ]);
    expect(h.starts).toEqual([]);
  });
});

/** A paid, unverified claim, for the mismatch test: built once so W8's assertions are readable. */
async function paidUnverifiedClaim(): Promise<Claim> {
  const claim = await opened();
  await paidUnverified(claim);
  return claim;
}
