/** `propose` through `runCommand`: real Postgres, the real model adapter, a stand-in provider. */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createAgentService } from '../../src/application/service.js';
import { parseCliArgs } from '../../src/cli-args.js';
import { runCommand } from '../../src/cli-commands.js';
import { createDeepSeekModel } from '../../src/infrastructure/model/deepseek-model.js';
import { completionJson, reply, useModelServers, type Handler } from '../support/model-server.js';
import { answerJson, useService, type Sender } from '../support/service-world.js';

const serve = useModelServers();
const { sender } = useService();

const answering = (recipient: string): Handler => reply(completionJson(answerJson(recipient)));

/** Runs `propose` for this sender against a provider that behaves as `handle` says. */
async function setup(s: Sender, handle: Handler = answering(s.aarav)) {
  const notes: string[] = [];
  /** How many lines were on screen each time the provider was called. */
  const notesAtCall: number[] = [];
  const server = await serve((response, call) => {
    notesAtCall.push(notes.length);
    handle(response, call);
  });
  const model = createDeepSeekModel({ apiKey: 'test-key', baseUrl: server.baseUrl });
  const service = createAgentService({ ...s.deps, model });
  const propose = async (amount: string, extra: string[] = [], message = 'send Aarav money') => {
    const args = parseCliArgs([
      'propose',
      '--sender',
      s.senderId,
      '--message',
      message,
      '--amount',
      amount,
      ...extra,
    ]);
    if (args.command === 'migrate') throw new Error('not a propose');
    const outcome = await runCommand(service, args, (line) => void notes.push(line));
    const view = outcome.out === undefined ? undefined : JSON.parse(outcome.out);
    return { ...outcome, view };
  };
  return { propose, notes, notesAtCall, requests: server.requests };
}

describe('propose', { timeout: 30_000 }, () => {
  it('P1 waits for approval: exit 0 and the approve command', async () => {
    const s = await sender();
    const { propose, notes, notesAtCall } = await setup(s);
    const result = await propose('0.5');
    expect(result.exitCode).toBe(0);
    expect(result.view).toMatchObject({
      state: 'awaiting_approval',
      requestId: expect.any(String),
    });
    expect(result.error).toBe(
      'waiting for approval (no_earlier_payout), to approve: ' +
        `pnpm --filter @allowance-vault/agent cli approve --sender='${s.senderId}' ` +
        `--proposal='${result.view.proposalId}' --decision='${result.view.decisionId}'`,
    );
    const id = result.view.requestId;
    expect(notes).toEqual([`request ${id} (if this run fails, repeat it with --request ${id})`]);
    expect(notesAtCall).toEqual([1]);
    expect((await s.receiptOf(result.view.proposalId)).request).toMatchObject({
      amount: 500_000n,
      route: 'PARTNER',
    });
  });

  it('P2 permitted: started, exit 0; the same request id again changes nothing', async () => {
    const s = await sender();
    await s.paid();
    const { propose, requests } = await setup(s);
    const id = randomUUID();
    const first = await propose('0.2', ['--request', id]);
    expect(first).toMatchObject({ exitCode: 0, error: 'approved and started' });
    expect(first.view).toMatchObject({ state: 'permitted', requestId: id, start: 'started' });

    const again = await propose('0.2', ['--request', id.toUpperCase()]);
    expect(again.exitCode).toBe(0);
    expect(again.error).toContain('approved earlier');
    expect(again.view).toMatchObject({ proposalId: first.view.proposalId, start: null });
    expect(requests).toHaveLength(1);
    expect(s.starter.calls).toHaveLength(1);
  });

  it('P3 refuses the same request id with another amount', async () => {
    const s = await sender();
    const { propose, requests } = await setup(s);
    const id = randomUUID();
    await propose('0.5', ['--request', id]);
    const other = await propose('0.6', ['--request', id]);
    expect(other).toMatchObject({ exitCode: 1, error: 'refused: RequestMismatch' });
    expect(other.out).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it('P4 denies over the cap without calling the model', async () => {
    const s = await sender();
    const { propose, requests } = await setup(s);
    const result = await propose('11');
    expect(result).toMatchObject({ exitCode: 1, error: 'denied: over_cap' });
    expect(result.view.state).toBe('denied');
    expect(requests).toHaveLength(0);
  });

  it('P5 denies when the model is down, saying nothing of its reply', async () => {
    const s = await sender();
    const { propose, requests } = await setup(s, reply('sekret-word', 500));
    const result = await propose('0.5');
    expect(result).toMatchObject({ exitCode: 1, error: 'denied: model_failure' });
    expect(`${result.out}${result.error}`).not.toContain('sekret');
    expect(requests).toHaveLength(1);
  });

  it('P6 permitted but not started: exit 1', async () => {
    const s = await sender();
    await s.paid();
    s.starter.reply = 'throw';
    const { propose } = await setup(s);
    const result = await propose('0.2');
    expect(result.exitCode).toBe(1);
    expect(result.error).toContain('could not be started');
    expect(result.view).toMatchObject({ state: 'permitted', start: 'failed' });
  });

  it('P7 prints nothing a terminal would act on', async () => {
    const s = await sender();
    const { propose } = await setup(s);
    const message = 'send Aarav\u202e \u001b[2J\u001b[31mmoney\u200b\u009b';
    const result = await propose('0.5', [], message);
    expect(`${result.out}${result.error}`.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(result.view.reasons).toContain('name_check_failed');
  });
});
