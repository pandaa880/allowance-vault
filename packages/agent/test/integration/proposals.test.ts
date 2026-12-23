import { describe, expect, it } from 'vitest';
import type { NewProposal } from '../../src/application/ports.js';
import type { PayoutRequest } from '../../src/domain/request.js';
import { agentQueries } from '../../src/infrastructure/pg/queries.js';
import { CHECK_VIOLATION } from '../support/sql.js';
import {
  insertProposal,
  messageRequest,
  newProposal,
  newSender,
  rowsOf,
  useStore,
} from '../support/world.js';

const { pool, store } = useStore();

const submit = (senderId: string, proposal: NewProposal) =>
  store.withSenderLock(senderId, (tx) => tx.insertOrFindProposal(proposal));

const repeatOf = (paymentId: string): PayoutRequest => ({
  kind: 'repeat',
  paymentId,
  amount: 100n,
});

const params = (
  senderId: string,
  fields: {
    kind?: string;
    message?: string | null;
    route?: string | null;
    paymentId?: string | null;
    amount?: string;
  },
) => {
  const row = {
    kind: 'message',
    message: 'send Aarav money',
    route: 'PARTNER',
    paymentId: null,
    amount: '1',
    ...fields,
  };
  return [
    newProposal().proposalId,
    senderId,
    newProposal().requestId,
    'a'.repeat(64),
    row.kind,
    row.message,
    row.route,
    row.paymentId,
    row.amount,
    1000,
  ];
};

describe('proposals', () => {
  it('S1 the same request twice returns the stored proposal', async () => {
    const senderId = newSender();
    const proposal = newProposal();
    const first = await submit(senderId, proposal);
    const second = await submit(senderId, { ...proposal, proposalId: newProposal().proposalId });
    expect(first).toMatchObject({ ok: true, value: { created: true } });
    expect(second).toMatchObject({
      ok: true,
      value: {
        created: false,
        proposal: {
          proposalId: proposal.proposalId,
          request: proposal.request,
          decision: null,
          firstDecidedAt: null,
        },
      },
    });
  });

  it('keeps the deadline by the database clock', async () => {
    const stored = await store.withSenderLock(newSender(), (tx) =>
      insertProposal(tx, newProposal({ deadlineMs: 60_000 })),
    );
    expect(stored.deadlineAt - stored.createdAt).toBe(60_000);
  });

  const paymentId = '00000000-0000-4000-8000-000000000001';
  it.each<[string, PayoutRequest, PayoutRequest]>([
    ['amount', messageRequest(), messageRequest({ amount: 101n })],
    ['message', messageRequest(), messageRequest({ message: 'send Priya money' })],
    ['route', messageRequest(), messageRequest({ route: 'WALLET' })],
    ['payment id', repeatOf(paymentId), repeatOf('00000000-0000-4000-8000-000000000002')],
    ['kind', messageRequest(), repeatOf(paymentId)],
  ])('S2 the same id with another %s is a mismatch', async (_name, original, changed) => {
    const senderId = newSender();
    const proposal = newProposal({ request: original });
    await submit(senderId, proposal);
    const before = await rowsOf(pool, senderId);
    const again = await submit(senderId, {
      ...newProposal({ request: changed }),
      requestId: proposal.requestId,
    });
    expect(again).toEqual({ ok: false, error: { kind: 'RequestMismatch' } });
    expect(await rowsOf(pool, senderId)).toEqual(before);
  });

  it('S3 the same request id of another sender is another proposal', async () => {
    const proposal = newProposal();
    const first = await submit(newSender(), proposal);
    const second = await submit(newSender(), {
      ...proposal,
      proposalId: newProposal().proposalId,
    });
    expect([first, second]).toMatchObject([
      { ok: true, value: { created: true } },
      { ok: true, value: { created: true } },
    ]);
  });

  it('S4 20 concurrent submits of one request create one', async () => {
    const senderId = newSender();
    const proposal = newProposal();
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        submit(senderId, { ...proposal, proposalId: newProposal().proposalId }),
      ),
    );
    expect(results.filter((result) => result.ok && result.value.created)).toHaveLength(1);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(await rowsOf(pool, senderId)).toMatchObject({ proposals: 1 });
  });

  it('S4b concurrent raw inserts without the lock store one row', async () => {
    const senderId = newSender();
    const values = params(senderId, {});
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        pool.query(agentQueries.insertProposal, [newProposal().proposalId, ...values.slice(1)]),
      ),
    );
    expect(results.reduce((sum, result) => sum + (result.rowCount ?? 0), 0)).toBe(1);
  });

  const noMessage = { kind: 'repeat', message: null, route: null, paymentId };
  it.each([
    ['amount 0', { amount: '0' }],
    ['a negative amount', { amount: '-1' }],
    ['a message request without a message', { message: null }],
    ['a message request without a route', { route: null }],
    ['a message request with a payment id', { paymentId }],
    ['a repeat with a message', { ...noMessage, message: 'send' }],
    ['a repeat with a route', { ...noMessage, route: 'PARTNER' }],
    ['a repeat without a payment id', { ...noMessage, paymentId: null }],
  ])('S5 the database refuses %s', async (_name, fields) => {
    await expect(
      pool.query(agentQueries.insertProposal, params(newSender(), fields)),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION });
  });

  it('S5 control: the database accepts a plain message request and a plain repeat', async () => {
    for (const fields of [{}, noMessage]) {
      const result = await pool.query(agentQueries.insertProposal, params(newSender(), fields));
      expect(result.rowCount).toBe(1);
    }
  });
});
