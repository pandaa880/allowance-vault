/** The service with the live adapter, over real Postgres and a local stand-in for the provider. */
import { describe, expect, it } from 'vitest';
import { createDeepSeekModel } from '../../src/infrastructure/model/deepseek-model.js';
import { completionJson, reply, useModelServers, type Handler } from '../support/model-server.js';
import { answerJson, useService, type Sender } from '../support/service-world.js';

const serve = useModelServers();
const { sender } = useService();

/** A paid recipient first, so that a good answer can be `auto`; then the live adapter. */
async function live(handle: (s: Sender) => Handler) {
  const s = await sender();
  await s.paid();
  const server = await serve(handle(s));
  const model = createDeepSeekModel({ apiKey: 'test-key', baseUrl: server.baseUrl });
  Object.assign(s.deps, { model });
  const result = await s.submit(s.message(222_222n));
  const { attempts, request } = await s.receiptOf(result.proposalId);
  return { s, server, result, attempts, request };
}

const good = (s: Sender): Handler => reply(completionJson(answerJson(s.aarav)));

describe('the service with the live adapter', () => {
  it('S1 a good answer for a paid recipient is permitted after one call', async () => {
    const { server, result, attempts } = await live(good);
    expect(result).toMatchObject({ state: 'permitted', reasons: [], start: 'started' });
    expect(server.requests).toHaveLength(1);
    expect(attempts).toMatchObject([{ outcome: 'valid', modelId: 'deepseek-flash/fp_test' }]);
  });

  it('S2 a blank answer is asked once more, and the second one is used', async () => {
    const { server, result, attempts } = await live((s) => (response, call) => {
      reply(completionJson(call === 1 ? '   ' : answerJson(s.aarav)))(response, call);
    });
    expect(result.state).toBe('permitted');
    expect(server.requests).toHaveLength(2);
    expect(attempts.map((a) => a.outcome)).toEqual(['invalid', 'valid']);
  });

  it('S3 a 503 is a model failure after one call', async () => {
    const { server, result, attempts } = await live(() => reply('busy', 503));
    expect(result).toMatchObject({ state: 'denied', claimId: null });
    expect(result.reasons).toContain('model_failure');
    expect(server.requests).toHaveLength(1);
    expect(attempts).toMatchObject([{ outcome: 'failed', response: null }]);
  });

  it('S4 a reply slower than the timeout is denied and the connection closed', async () => {
    const { server, result } = await live(() => () => {});
    expect(result.state).toBe('denied');
    expect(result.reasons).toContain('model_failure');
    expect(server.requests).toHaveLength(1);
    await server.requests[0]?.closed;
  });

  it('S5 an answer with an amount is asked once more, then denied', async () => {
    const { s, server, result, attempts, request } = await live((world) =>
      reply(completionJson(answerJson(world.aarav, { amount: '999999999' }))),
    );
    expect(result.state).toBe('denied');
    expect(result.reasons).toContain('model_failure');
    expect(server.requests).toHaveLength(2);
    expect(attempts.map((a) => a.outcome)).toEqual(['invalid', 'invalid']);
    expect(request.amount).toBe(222_222n);
    expect(s.starter.calls).toEqual([]);
  });

  it('M12 an escaped NUL in the recipient is a stored denial, not a database error', async () => {
    const { s, result, attempts } = await live(() => reply(completionJson(answerJson('x\0'))));
    expect(result).toMatchObject({ state: 'denied', claimId: null });
    expect(attempts).not.toEqual([]);
    expect(s.starter.calls).toEqual([]);
  });

  it.each(['{"intent":"\0"}', 'half \ud800'])(
    'M12 content Postgres cannot store is a stored model failure: %j',
    async (content) => {
      const { result, attempts } = await live(() => reply(completionJson(content)));
      expect(result.state).toBe('denied');
      expect(result.reasons).toContain('model_failure');
      expect(attempts).toMatchObject([{ outcome: 'failed', response: null }]);
    },
  );
});
