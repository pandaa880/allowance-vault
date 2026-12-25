import * as vault from '@allowance-vault/client';
import type { Address } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { createMockPartner, MockPartnerClient, serveMockPartner } from '../../src/index.js';
import {
  claimBody,
  payee,
  startChainPartner,
  type ChainPartner,
} from '../support/chain-partner.js';
import {
  AMOUNT,
  attester,
  DETAILS,
  NOW_SECONDS,
  OTHER_MINT,
  owned,
  SALT_HEX,
  stranger,
  tokenAccount,
} from '../support/claims.js';
import { createQuoteId, postPayout } from '../support/requests.js';

const { ClaimState } = vault;

const frozen = <T extends { readonly data: Uint8Array }>(account: T): T => ({
  ...account,
  data: account.data.with(108, 2),
});

describe('chain mode over HTTP', () => {
  it('accepts at once as `pending`, with nothing signed', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();

    const payout = await test.accept(claim);

    expect(payout).toMatchObject({ status: 'pending', reference: claim });
    expect(test.chain.sent).toHaveLength(0);
  });

  it.each([
    ['another payee', { payee: payee('upi:mallory@okbank') }],
    ['the right payee with the wrong salt', { payee: payee(DETAILS, '08'.repeat(32)) }],
    ['an amount one unit off', { amount: String(AMOUNT + 1n) }],
  ])('answers 422 to %s, leaving no trace', async (_attack, overrides) => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();

    const response = await test.pay(claim, overrides, 'key-1');
    const text = await response.text();

    expect(response.status).toBe(422);
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'validation_error' } });
    expect(text).not.toContain('okbank');
    expect(await test.store.listPayouts()).toHaveLength(0);
    await test.settle(2);
    expect(test.chain.sent).toHaveLength(0);
    // The key was released, so the right request may use it.
    expect((await test.pay(claim, {}, 'key-1')).status).toBe(201);
  });

  it('leaves the quote unspent when it refuses', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    const quoteId = await createQuoteId(test.partner.app, { sourceAmount: String(AMOUNT) });

    const refused = await test.pay(claim, { quoteId, payee: payee('upi:mallory@okbank') });

    expect(refused.status).toBe(422);
    expect(await test.store.isQuoteConsumed(quoteId)).toBe(false);
    expect((await test.accept(claim, { quoteId })).quoteId).toBe(quoteId);
  });

  it.each<[string, number, (test: ChainPartner, claim: Address) => Record<string, unknown>]>([
    ['another payee', 422, () => ({ payee: payee('upi:mallory@okbank') })],
    ['another salt', 422, () => ({ payee: payee(DETAILS, '08'.repeat(32)) })],
    ['another amount', 422, () => ({ amount: String(AMOUNT + 1n) })],
    [
      'a released claim',
      422,
      (test, claim) => (test.chain.setState(claim, ClaimState.Released), {}),
    ],
    [
      'a claim not yet approved',
      500,
      (t, claim) => (t.chain.setState(claim, ClaimState.Requested), {}),
    ],
    ['a claim that cannot be read', 500, (test, claim) => (test.chain.failingReads.add(claim), {})],
    ['a closed claim', 500, (test, claim) => ((test.chain.claim(claim).closed = true), {})],
    ['no settlement account', 500, (test) => ((test.chain.settlement = null), {})],
  ])('leaves the quote unspent when it refuses %s', async (_why, status, arrange) => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    const quoteId = await createQuoteId(test.partner.app, { sourceAmount: String(AMOUNT) });
    const overrides = arrange(test, claim);

    const response = await test.pay(claim, { quoteId, ...overrides });

    expect(response.status).toBe(status);
    expect(await test.store.isQuoteConsumed(quoteId)).toBe(false);
    expect(await test.store.listPayouts()).toHaveLength(0);
  });

  it('does not hide a released claim behind an expired quote', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    const quoteId = await createQuoteId(test.partner.app, { sourceAmount: String(AMOUNT) });
    test.chain.nowSeconds = NOW_SECONDS + 3600n;
    test.chain.setState(claim, ClaimState.Released);

    const response = await test.pay(claim, { quoteId });

    expect(await response.json()).toMatchObject({ error: { code: 'validation_error' } });
  });

  it.each([
    ['is missing', null],
    ['belongs to somebody else', tokenAccount(stranger.address)],
    ['is of another mint', tokenAccount(attester.address, OTHER_MINT)],
    ['is frozen', frozen(tokenAccount(attester.address))],
    ['is not a token account', owned(tokenAccount(attester.address).data)],
  ])('accepts nothing while the settlement account %s', async (_why, settlement) => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    test.chain.settlement = settlement;

    expect((await test.pay(claim)).status).toBe(500);
    expect(test.errors).toEqual(['claim check']);
    expect(await test.store.listPayouts()).toHaveLength(0);
  });

  it('takes the salt in either case as one request', async () => {
    const test = await startChainPartner();
    const saltHex = 'AB'.repeat(32);
    const salt = new Uint8Array(32).fill(0xab);
    const claim = await test.chain.addClaim(0n, { salt });

    const first = await test.pay(claim, { payee: payee(DETAILS, saltHex) });
    const second = await test.pay(claim, { payee: payee(DETAILS, saltHex.toLowerCase()) });

    expect([first.status, second.status]).toEqual([201, 200]);
  });

  it('refuses a quote for another amount', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    const quoteId = await createQuoteId(test.partner.app, { sourceAmount: String(AMOUNT - 1n) });

    const response = await test.pay(claim, { quoteId });

    expect(response.status).toBe(400);
    expect(await test.store.listPayouts()).toHaveLength(0);
  });

  it('refuses a claim that was released before it knew of it', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    test.chain.setState(claim, ClaimState.Released);

    expect((await test.pay(claim)).status).toBe(422);
    await test.settle();
    expect(await test.store.listPayouts()).toHaveLength(0);
  });

  it('refuses a restarted partner`s released claim: no INR', async () => {
    const first = await startChainPartner();
    const claim = await first.chain.addClaim();
    await first.accept(claim);
    await first.worker.tick();
    expect(first.chain.claim(claim).state).toBe(ClaimState.Released);

    const restarted = await startChainPartner();
    await restarted.chain.addClaim();
    restarted.chain.setState(claim, ClaimState.Released);

    expect((await restarted.pay(claim)).status).toBe(422);
    expect(await restarted.store.listPayouts()).toHaveLength(0);
  });

  it.each([
    ['is not approved yet', ClaimState.Requested],
    ['cannot be read', undefined],
  ])('answers 500 and releases the key while the claim %s', async (_why, state) => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    if (state === undefined) test.chain.failingReads.add(claim);
    else test.chain.setState(claim, state);

    const early = await test.pay(claim, {}, 'key-1');
    expect(early.status).toBe(500);
    expect(await test.store.listPayouts()).toHaveLength(0);

    test.chain.failingReads.clear();
    test.chain.setState(claim, ClaimState.Approved);
    expect((await test.pay(claim, {}, 'key-1')).status).toBe(201);
  });

  it.each([ClaimState.Rejected, ClaimState.Cancelled, ClaimState.Expired])(
    'saves an ended claim (state %i) as `failed`, with nothing signed',
    async (state) => {
      const test = await startChainPartner();
      const claim = await test.chain.addClaim();
      test.chain.setState(claim, state);

      expect((await test.accept(claim)).status).toBe('failed');
      await test.settle(2);
      expect(test.chain.sent).toHaveLength(0);
    },
  );

  it('saves a claim past its expiry as `failed`, though the chain still says `Approved`', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    test.chain.nowSeconds = NOW_SECONDS + 86_400n;

    expect((await test.accept(claim)).status).toBe('failed');
    await test.settle(2);
    expect(test.chain.sent).toHaveLength(0);
  });

  it('answers a repeat even when new payouts time out', async () => {
    const test = await startChainPartner({ timeout: 'drop' });
    const claim = await test.chain.addClaim();
    await test.pay(claim, {}, 'key-a').catch(() => undefined);

    expect((await test.pay(claim, {}, 'key-b')).status).toBe(200);
  });

  it.each(['strong', 'weak'] as const)(
    'keeps one payout for two calls at once with different keys, %s mode',
    async (mode) => {
      const test = await startChainPartner({ mode });
      const claim = await test.chain.addClaim();
      const quoteId = await createQuoteId(test.partner.app, { sourceAmount: String(AMOUNT) });

      const responses = await Promise.all([
        test.pay(claim, { quoteId }, 'key-a'),
        test.pay(claim, { quoteId }, 'key-b'),
      ]);
      const bodies = await Promise.all(responses.map((response) => response.json()));

      expect(responses.map((response) => response.status).toSorted((a, b) => a - b)).toEqual([
        200, 201,
      ]);
      expect(bodies[0]).toEqual(bodies[1]);
      expect(await test.store.listPayouts()).toHaveLength(1);
    },
  );

  it.each([
    ['strong', 'another amount', { amount: String(AMOUNT + 1n) }],
    ['strong', 'another payee', { payee: payee('upi:mallory@okbank') }],
    ['weak', 'another amount', { amount: String(AMOUNT + 1n) }],
    ['weak', 'another payee', { payee: payee('upi:mallory@okbank') }],
  ] as const)('%s mode answers 409 to the same claim with %s', async (mode, _attack, overrides) => {
    const test = await startChainPartner({ mode });
    const claim = await test.chain.addClaim();
    await test.accept(claim);

    for (const key of [`key-${claim}`, 'another-key']) {
      const response = await test.pay(claim, overrides, key);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'idempotency_conflict' } });
    }
    expect(await test.store.listPayouts()).toHaveLength(1);
  });

  it('never answers `quote_expired` once accepted, even when the quote runs out', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    const quoteId = await createQuoteId(test.partner.app, { sourceAmount: String(AMOUNT) });
    await test.accept(claim, { quoteId });
    test.chain.holdSends = true;
    await test.worker.tick();
    test.chain.nowSeconds = NOW_SECONDS + 3600n;

    for (const key of [`key-${claim}`, 'another-key', undefined]) {
      const response = await test.pay(claim, { quoteId }, key);
      expect(response.status).toBeLessThan(300);
    }
  });

  it('captures once when the capture lands late and the pay call is repeated', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    const quoteId = await createQuoteId(test.partner.app, { sourceAmount: String(AMOUNT) });
    await test.accept(claim, { quoteId });
    test.chain.holdSends = true;
    await test.worker.tick();
    test.chain.nowSeconds = NOW_SECONDS + 3600n;
    test.chain.holdSends = false;
    test.chain.deliver();

    expect((await test.pay(claim, { quoteId }, 'retry')).status).toBe(200);
    await test.settle();

    expect(test.chain.count('capture')).toBe(1);
    expect(await test.store.listPayouts()).toHaveLength(1);
    expect(await test.status(claim)).toBe('paid');
  });

  it('keeps the payee out of the payout, the statement and the idempotency record', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    const records: string[] = [];
    const claimKey = test.store.claimIdempotencyKey.bind(test.store);
    test.store.claimIdempotencyKey = (record, nowMs) => {
      records.push(record.canonicalRequest);
      return claimKey(record, nowMs);
    };

    await test.accept(claim);
    await test.settle();
    const statement = await test.partner.app.request(`/statements?from=0&to=${Date.now() * 2}`);
    const claimPayouts = await test.store.listClaimPayouts();
    expect(claimPayouts).toHaveLength(1);
    const seen = [
      JSON.stringify(claimPayouts, (_, value) => (typeof value === 'bigint' ? `${value}` : value)),
      JSON.stringify(await test.store.listPayouts()),
      await statement.text(),
      ...records,
    ].join();

    expect(seen).toContain(claim);
    expect(seen).not.toContain(DETAILS);
    expect(seen).not.toContain(SALT_HEX);
    expect(records[0]).toMatch(/^[0-9a-f]{64}$/);
  });

  it('requires a quote in chain mode', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();

    expect((await test.pay(claim, { quoteId: undefined })).status).toBe(400);
  });

  it('requires a payee in chain mode and refuses one outside it', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();

    expect((await test.pay(claim, { payee: undefined })).status).toBe(400);
    const plain = createMockPartner({ mode: 'strong' });
    expect((await postPayout(plain.app, claimBody(claim))).status).toBe(400);
  });

  it('carries the payee through the HTTP client', async () => {
    const test = await startChainPartner();
    const claim = await test.chain.addClaim();
    const served = await serveMockPartner(test.partner);
    try {
      const client = new MockPartnerClient({ baseUrl: served.baseUrl, timeoutMs: 5000 });
      const quoteId = await createQuoteId(test.partner.app, { sourceAmount: String(AMOUNT) });
      const submitted = await client.submit({
        idempotencyKey: 'key-1',
        amount: String(AMOUNT),
        currency: 'USDC',
        reference: claim,
        quoteId,
        payee: payee(),
      });

      expect(submitted).toMatchObject({ ok: true, value: { status: 'pending' } });
    } finally {
      await served.close();
    }
  });

  it('refuses a reference that is not a claim address', async () => {
    const test = await startChainPartner();

    const body = claimBody(stranger.address, {
      reference: 'claim-1',
      metadata: { claimId: 'claim-1' },
      quoteId: 'qt_1',
    });
    expect((await postPayout(test.partner.app, body)).status).toBe(422);
    expect((await test.pay(stranger.address)).status).toBe(500);
  });
});
