/** Each command once through the real entry file, on a Temporal dev server with no worker. */
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { payoutWorkflowId } from '@allowance-vault/payout-workflow';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTemporal } from '../../../payout-workflow/test/support/harness.js';
import { createAgentService } from '../../src/application/service.js';
import { parseCliArgs } from '../../src/cli-args.js';
import { NO_LOGIN_NOTICE, runCommand } from '../../src/cli-commands.js';
import { createDeepSeekModel } from '../../src/infrastructure/model/deepseek-model.js';
import { completionJson, reply, useModelServers } from '../support/model-server.js';
import { runCli, useOwnDatabase } from '../support/processes.js';
import { answerJson, useService, type Sender } from '../support/service-world.js';

const serve = useModelServers();
const url = useOwnDatabase();
const { ledger, sender } = useService(url);

let env: TestWorkflowEnvironment;
beforeAll(async () => {
  env = await startTemporal();
}, 180_000);
afterAll(async () => {
  await env?.teardown();
});

const cli = (...args: string[]) =>
  runCli(args, {
    DATABASE_URL: url,
    TEMPORAL_ADDRESS: env.address,
    TEMPORAL_NAMESPACE: env.namespace ?? 'default',
  });

const target = (s: Sender, proposalId: string) => [
  '--sender',
  s.senderId,
  '--proposal',
  proposalId,
];

const started = async (claimId: string): Promise<boolean> =>
  env.client.workflow
    .getHandle(payoutWorkflowId(claimId))
    .describe()
    .then(
      () => true,
      () => false,
    );

const receiptOf = async (s: Sender, proposalId: string) =>
  (await s.receiptOf(proposalId)).decisions.at(-1);

describe('CLI', { timeout: 60_000 }, () => {
  it('C1 lists claims: exit 0, and 2 once one is stuck', async () => {
    const s = await sender();
    const claim = await s.permitted(111_111n);
    const calm = await cli('claims', '--sender', s.senderId);
    expect(calm).toMatchObject({ code: 0, stderr: '' });
    expect(calm.stdout).toContain(claim.claimId);
    expect((await cli('claims', '--sender', s.senderId, '--stuck')).stdout).toBe('no claims\n');

    // A hold with no FX terms has no known end, which is stuck at once.
    await claim.ledger.open();
    await claim.ledger.reserve();
    await claim.ledger.reserved();
    await ledger.applyClaimEvent(claim.claimId, { type: 'fx_hold' });
    const stuck = await cli('claims', '--sender', s.senderId, '--stuck', '--format', 'json');
    expect(stuck.code).toBe(2);
    expect(JSON.parse(stuck.stdout)).toEqual([
      expect.objectContaining({ claimId: claim.claimId, health: 'stuck', amount: '111111' }),
    ]);
  });

  it('C2 approve needs the newest decision id', async () => {
    const s = await sender();
    const waiting = await s.submit(s.message(222_222n));
    const args = ['approve', ...target(s, waiting.proposalId)];
    expect((await cli(...args)).code).toBe(1);

    const stale = await cli(...args, '--decision', randomUUID());
    expect(stale).toMatchObject({ code: 1, stdout: '', stderr: 'refused: StaleDecision\n' });
    expect((await receiptOf(s, waiting.proposalId))?.state).toBe('awaiting_approval');

    const approved = await cli(...args, '--decision', waiting.decisionId ?? '');
    expect(approved).toMatchObject({ code: 0, stderr: '' });
    expect(approved.stdout).toContain(NO_LOGIN_NOTICE);
    const claimId = (await receiptOf(s, waiting.proposalId))?.claimId ?? '';
    expect(await started(claimId)).toBe(true);
  });

  it('C3 reject closes a waiting proposal', async () => {
    const s = await sender();
    const waiting = await s.submit(s.message(222_222n));
    expect((await cli('reject', ...target(s, waiting.proposalId))).code).toBe(0);
    expect((await receiptOf(s, waiting.proposalId))?.state).toBe('closed');
    expect((await cli('reject', ...target(s, waiting.proposalId))).stderr).toBe(
      'refused: NotWaiting\n',
    );
  });

  it('C3 receipt prints the stored record, and refuses another sender', async () => {
    const [s, other] = [await sender(), await sender()];
    const waiting = await s.submit(s.message(222_222n));
    const shown = await cli('receipt', ...target(s, waiting.proposalId));
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      proposalId: waiting.proposalId,
      request: { amount: '222222' },
    });
    const refused = await cli('receipt', ...target(other, waiting.proposalId));
    expect(refused).toMatchObject({ code: 1, stderr: 'refused: UnknownProposal\n' });
  });

  it('C3 start starts an unknown claim, and refuses one the ledger knows', async () => {
    const s = await sender();
    s.starter.reply = 'throw';
    const claim = await s.permitted(333_333n);
    const first = await cli('start', ...target(s, claim.proposalId));
    expect(first).toMatchObject({ code: 0, stderr: '' });
    expect(await started(claim.claimId)).toBe(true);

    const again = await cli('start', ...target(s, claim.proposalId));
    expect(again).toMatchObject({ code: 1, stdout: '' });
    expect(again.stderr).toContain('nothing new was started');

    await claim.ledger.open();
    const known = await cli('start', ...target(s, claim.proposalId));
    expect(known).toMatchObject({ code: 1, stderr: 'refused: NotStartable\n' });
  });

  it('C7 the approve command that propose prints works when run', async () => {
    const s = await sender();
    const { baseUrl } = await serve(reply(completionJson(answerJson(s.aarav))));
    const model = createDeepSeekModel({ apiKey: 'test-key', baseUrl });
    const typed = `propose --sender ${s.senderId} --amount 0.5 --message`;
    const args = parseCliArgs([...typed.split(' '), 'send Aarav money']);
    if (args.command === 'migrate') throw new Error('not a propose');
    const proposed = await runCommand(createAgentService({ ...s.deps, model }), args, () => {});
    const printed = proposed.error?.split('/agent cli ')[1] ?? '';
    // A real shell takes the quotes off, as it would for the person who pastes the line.
    const words = execFileSync('sh', ['-c', `printf '%s\\n' ${printed}`], { encoding: 'utf8' });

    const approved = await cli(...words.trim().split('\n'));
    expect(approved).toMatchObject({ code: 0, stderr: '' });
    const { proposalId } = JSON.parse(proposed.out ?? '');
    const claimId = (await receiptOf(s, proposalId))?.claimId ?? '';
    expect(await started(claimId)).toBe(true);
  });

  it('C4 a bad command line or a missing key exits 1 before anything connects', async () => {
    let connections = 0;
    const listener = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    const port = typeof address === 'object' ? address?.port : undefined;
    const settings = { DATABASE_URL: `postgres://u:p@127.0.0.1:${port}/x` };
    try {
      for (const args of [
        ['pay-everyone'],
        ['claims', '--sender', 'a', '--everything'],
        ['claims'],
        ['approve', '--sender', 'a', '--proposal', 'b'],
      ]) {
        const result = await runCli(args, settings);
        expect(result).toMatchObject({ code: 1, stdout: '' });
        expect(result.stderr).toContain('usage:');
      }
      const propose = ['propose', '--sender', 'a', '--message', 'sekret-word', '--amount'];
      expect((await runCli([...propose, '1e3'], settings)).stderr).toContain('--amount');
      // No key at all, and one a header cannot carry: named, never shown.
      for (const key of [{}, { DEEPSEEK_API_KEY: 'sekret word' }]) {
        const result = await runCli([...propose, '1'], { ...settings, ...key });
        expect(result).toEqual({
          code: 1,
          stdout: '',
          stderr: 'missing or invalid setting: DEEPSEEK_API_KEY\n',
        });
      }
      expect(connections).toBe(0);
    } finally {
      listener.close();
    }
  });

  it('C5 escapes hidden characters of a stored message', async () => {
    const s = await sender();
    const message = 'send Aarav\u202e \u001b[31mmoney\u200b\u009b';
    const waiting = await s.submit(s.message(222_222n, message));
    const shown = await cli('receipt', ...target(s, waiting.proposalId));
    expect(shown.stdout.replaceAll('\n', '')).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(JSON.parse(shown.stdout).request.message).toBe(message);
  });

  it('C6 a failure says nothing of the connection string or any stored text', async () => {
    const settings = { DATABASE_URL: 'postgres://vault:sekret-word@127.0.0.1:1/vault_test' };
    const down = await runCli(['claims', '--sender', 'Aarav'], settings);
    expect(down).toMatchObject({ code: 1, stdout: '' });
    expect(down.stderr).toMatch(/^failed: [A-Za-z0-9_ ]+\n$/);
    const unset = await runCli(['claims', '--sender', 'a'], { DATABASE_URL: 'sekret-word' });
    expect(unset.stderr).toBe('missing or invalid setting: DATABASE_URL\n');
    const typed = await runCli(['send sekret-word to Aarav'], settings);
    expect(typed.stderr).not.toMatch(/sekret|Aarav/);
  });
});
