import * as vault from '@allowance-vault/client';
import { describe, expect, it, vi } from 'vitest';
import { startChainPartner } from '../support/chain-partner.js';
import { AMOUNT, NOW_SECONDS } from '../support/claims.js';
import { createRecordingFetch } from '../support/webhook.js';

const { ClaimState } = vault;
const SECRET = `whsec_${btoa('a-test-secret-of-32-bytes-length')}`;

async function accepted(...options: Parameters<typeof startChainPartner>) {
  const test = await startChainPartner(...options);
  const claim = await test.chain.addClaim();
  const payout = await test.accept(claim);
  return { ...test, claim, payout };
}

function webhooks() {
  const recorded = createRecordingFetch(() => new Response(null, { status: 200 }));
  return {
    webhook: { url: 'http://receiver.test', secret: SECRET, fetch: recorded.fetch },
    types: () => recorded.requests.map((request) => JSON.parse(request.body).type),
    bodies: () => recorded.requests.map((request) => request.body).join(),
  };
}

describe('claim worker', () => {
  it('captures, pays INR once and confirms', async () => {
    const hooks = webhooks();
    const test = await accepted({ webhook: hooks.webhook });

    await test.settle();

    expect(test.chain.executed.map((done) => done.action)).toEqual(['capture', 'confirm']);
    expect(test.chain.claim(test.claim).state).toBe(ClaimState.PartnerConfirmed);
    expect(await test.status(test.claim)).toBe('paid');
    await vi.waitFor(() => expect(hooks.types()).toEqual(['payout.paid']));
    expect(hooks.bodies()).not.toContain('okbank');
    expect(test.chain.partnerBalance).toBe(AMOUNT);
  });

  it.each(['processed', 'confirmed'] as const)('pays no INR on a %s capture', async (level) => {
    const test = await accepted();
    test.chain.level = level;

    await test.settle(3);
    expect(await test.status(test.claim)).toBe('pending');

    test.chain.finalize();
    await test.settle();
    expect(await test.status(test.claim)).toBe('paid');
    expect(test.chain.count('capture')).toBe(1);
  });

  it('gets through lost send answers', async () => {
    const test = await accepted();
    test.chain.loseSendAnswers = true;

    await test.settle();

    expect(test.chain.count('capture')).toBe(1);
    expect(test.chain.claim(test.claim).state).toBe(ClaimState.PartnerConfirmed);
  });

  it('waits, then looks again, when a send has no answer in time', async () => {
    const test = await accepted();
    test.chain.holdSends = true;
    await test.worker.tick();
    expect(test.errors).toEqual([test.payout.id]);
    test.chain.holdSends = false;
    test.chain.deliver();

    await test.worker.tick();
    expect(await test.status(test.claim)).toBe('pending');
    test.clock.advance(1000);
    await test.worker.tick();

    expect(await test.status(test.claim)).toBe('paid');
    expect(test.chain.sent).toHaveLength(1);
  });

  it('never reads the claim from before its own last step', async () => {
    const test = await accepted();
    await test.worker.tick();
    const landedAt = test.chain.slot;

    await test.worker.tick();

    expect(test.chain.minSlots.at(-1)).toBe(landedAt);
  });

  it('runs one step at a time per payout', async () => {
    const test = await accepted();

    await Promise.all([test.worker.tick(), test.worker.tick(), test.worker.tick()]);

    expect(test.chain.sent).toHaveLength(1);
  });

  it('fails with no INR when the claim is cancelled before the capture lands', async () => {
    const hooks = webhooks();
    const test = await accepted({ webhook: hooks.webhook });
    test.chain.holdSends = true;
    await test.worker.tick();
    test.chain.setState(test.claim, ClaimState.Cancelled);
    test.chain.holdSends = false;
    test.chain.deliver();

    await test.settle();

    expect(await test.status(test.claim)).toBe('failed');
    await vi.waitFor(() => expect(hooks.types()).toEqual(['payout.failed']));
    expect(test.chain.partnerBalance).toBe(0n);
  });

  it('pays when the capture lands before the cancel', async () => {
    const test = await accepted();
    await test.worker.tick();
    // From here on the program refuses a cancel.
    expect(test.chain.claim(test.claim).state).toBe(ClaimState.Released);
    await test.settle();

    expect(await test.status(test.claim)).toBe('paid');
  });

  it('captures after the program pause is lifted', async () => {
    const test = await accepted();
    test.chain.paused = true;
    await test.settle(3);
    expect(test.chain.sent).toHaveLength(0);
    expect(await test.status(test.claim)).toBe('pending');
    // The operator hears why nothing moves.
    expect(test.errors).toContain(test.payout.id);

    test.chain.paused = false;
    await test.settle();

    expect(await test.status(test.claim)).toBe('paid');
  });

  it('fails when paused until the claim expires', async () => {
    const test = await accepted();
    test.chain.paused = true;
    await test.settle(3);
    test.chain.nowSeconds = NOW_SECONDS + 90_000n;
    test.chain.setState(test.claim, ClaimState.Expired);

    await test.settle();

    expect(await test.status(test.claim)).toBe('failed');
    expect(test.chain.sent).toHaveLength(0);
  });

  it('fails a claim that ended and was closed before it looked', async () => {
    const test = await accepted();
    test.chain.slot += 1n;
    test.chain.claim(test.claim).closed = true;

    await test.settle(2);

    expect(await test.status(test.claim)).toBe('failed');
  });

  it('returns the USDC when INR fails: `fail_payout`, then `refund_claim`', async () => {
    const test = await accepted({ outcome: 'failed' });

    await test.settle();

    expect(test.chain.executed.map((done) => done.action)).toEqual(['capture', 'fail', 'refund']);
    expect(test.chain.claim(test.claim).state).toBe(ClaimState.Refunded);
    expect(test.chain.vaultBalance).toBe(600_000_000n);
    expect(test.chain.partnerBalance).toBe(0n);
  });

  it.each([
    ['before', 2],
    ['after', 3],
  ])('refunds a reversal %s the confirm once', async (_when, ticks) => {
    const test = await accepted();
    for (let tick = 0; tick < ticks; tick += 1) await test.worker.tick();
    expect(test.chain.count('confirm')).toBe(ticks - 2);

    await test.partner.reversePayout(test.payout.id, 'bank_return');
    await test.settle();

    expect(test.chain.count('refund')).toBe(1);
    expect(test.chain.claim(test.claim).state).toBe(ClaimState.Refunded);
    expect(test.chain.partnerBalance).toBe(0n);
  });

  it('notices a reversal that comes long after the claim was confirmed', async () => {
    const test = await accepted();
    await test.settle();

    await test.partner.reversePayout(test.payout.id, 'partner_recall');
    await test.settle();

    expect(test.chain.count('refund')).toBe(1);
  });

  it('leaves it to a person when a reversal finds its claim closed', async () => {
    const test = await accepted();
    await test.settle();
    test.chain.slot += 1n;
    test.chain.claim(test.claim).closed = true;
    await test.partner.reversePayout(test.payout.id, 'bank_return');

    await test.settle();

    expect(test.errors).toEqual([test.payout.id]);
    expect(test.chain.count('refund')).toBe(0);
  });

  it('does not ask for a second refund when the first landed unseen and the claim is gone', async () => {
    const messages: string[] = [];
    const test = await accepted({}, (_id, error) => messages.push(String(error)));
    await test.settle();
    await test.partner.reversePayout(test.payout.id, 'bank_return');
    test.chain.holdSends = true;
    await test.worker.tick();
    test.chain.holdSends = false;
    test.chain.deliver();
    test.chain.claim(test.claim).closed = true;

    await test.settle();

    expect(test.chain.count('refund')).toBe(1);
    expect(messages.at(-1)).toContain('check on chain whether it was refunded');
  });

  it('dates the statement line by the payment, not by the pay call', async () => {
    const test = await accepted();
    test.chain.nowSeconds += 3600n;

    await test.settle();

    const at = Number(NOW_SECONDS + 3600n) * 1000;
    const lines = async (from: number, to: number) =>
      (await test.partner.app.request(`/statements?from=${from}&to=${to}`)).text();
    expect(await lines(0, at)).toBe('');
    expect(await lines(at, at + 1)).toContain(test.payout.id);
  });

  it('finishes the others when one payout`s node calls keep failing', async () => {
    const test = await accepted();
    const second = await test.chain.addClaim(1n);
    await test.accept(second);
    test.chain.failingReads.add(test.claim);

    await test.settle();

    expect(await test.status(second)).toBe('paid');
    expect(await test.status(test.claim)).toBe('pending');
    expect(test.errors).toContain(test.payout.id);
  });

  it('waits longer after each failure', async () => {
    const test = await accepted();
    test.chain.failingReads.add(test.claim);
    const attemptsAt: number[] = [];

    for (let time = 0; time <= 31_000; time += 1000) {
      const before = test.errors.length;
      await test.worker.tick();
      if (test.errors.length > before) attemptsAt.push(time);
      test.clock.advance(1000);
    }

    expect(attemptsAt).toEqual([0, 1000, 3000, 7000, 15_000, 23_000, 31_000]);
  });

  it('waits longer while there is nothing to do yet', async () => {
    const test = await accepted();
    // As a node that does not show the approval yet.
    test.chain.setState(test.claim, ClaimState.Requested);
    const readsAt: number[] = [];

    for (let time = 0; time <= 31_000; time += 1000) {
      const before = test.chain.minSlots.length;
      await test.worker.tick();
      if (test.chain.minSlots.length > before) readsAt.push(time);
      test.clock.advance(1000);
    }

    expect(readsAt).toEqual([0, 1000, 3000, 7000, 15_000, 23_000, 31_000]);
    expect(test.errors).toEqual([]);
  });

  it('raises no alarm when the claim is closed right after our refund landed', async () => {
    const test = await accepted();
    await test.settle();
    await test.partner.reversePayout(test.payout.id, 'bank_return');
    await test.worker.tick();
    expect(test.chain.count('refund')).toBe(1);
    test.chain.slot += 1n;
    test.chain.claim(test.claim).closed = true;

    await test.settle();

    expect(test.errors).toEqual([]);
  });

  it('waits for the steps under way also when the clock fails', async () => {
    const test = await accepted();
    const sleep = test.clock.sleep.bind(test.clock);
    // Only the wait between rounds fails; landing still has its clock.
    test.clock.sleep = (milliseconds, signal) =>
      milliseconds === 1000 ? Promise.reject(new Error('no clock')) : sleep(milliseconds, signal);

    await expect(test.worker.run(new AbortController().signal)).rejects.toThrow('no clock');

    expect(test.chain.claim(test.claim).state).toBe(ClaimState.Released);
  });

  it('runs until it is stopped', async () => {
    const test = await accepted();
    const stop = new AbortController();
    const running = test.worker.run(stop.signal);
    while (test.chain.claim(test.claim).state !== ClaimState.PartnerConfirmed) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    stop.abort();
    await running;

    expect(await test.status(test.claim)).toBe('paid');
  });
});
