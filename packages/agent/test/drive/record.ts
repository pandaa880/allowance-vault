/**
 * `pnpm record`: writes `docs/recorded-run.md`, a run with the real model. It asks the model twice
 * (four calls at most), so it needs `DEEPSEEK_API_KEY` and costs a fraction of a cent. The rest is
 * local and the partner is a mock. Nothing is written unless every check holds.
 */
import { deepStrictEqual, match, ok } from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createPgLedger, createPgLedgerReader } from '@allowance-vault/ledger';
import { createMockPartner, serveMockPartner, TIMEOUT_FAULTS } from '@allowance-vault/mock-partner';
import { z } from 'zod';
import { CONFIRMED_RATE } from '../../../payout-workflow/test/support/harness.js';
import { createAgentService } from '../../src/application/service.js';
import { scopeOf } from '../../src/domain/period.js';
import { readModelSettings } from '../../src/env.js';
import { PgAgentStore } from '../../src/infrastructure/pg/pg-agent-store.js';
import { noModel } from '../../src/no-model.js';
import { runCli, startWorker } from '../support/processes.js';
import { startStack, type Cleanup, type Stack } from './stack.js';

const OUTPUT = fileURLToPath(new URL('../../../../docs/recorded-run.md', import.meta.url));
// By position, because the scan for inline SQL reads the name as a statement.
const [, LOSE_REPLY] = TIMEOUT_FAULTS;
const SENDER = 'demo-parent';
const SCOPE = scopeOf(SENDER, 'p0');
const FUNDED = 100_000_000n;
const AMOUNT = 25_000_000n;
const STATE_WITHIN_MS = 60_000;

const proposal = z.object({
  proposalId: z.string(),
  decisionId: z.string().nullable(),
  state: z.string(),
  reasons: z.array(z.string()),
  recipient: z.object({ name: z.string() }).nullable(),
});
const claims = z.array(z.object({ claimId: z.string(), state: z.string() }));
const attempts = z.object({ attempts: z.array(z.object({ modelId: z.string() })).min(1) });

const page: string[] = [];
const write = (text: string): void => {
  page.push(text);
  process.stdout.write(`${text}\n`);
};

const quoted = (arg: string): string => (/^[\w./-]+$/.test(arg) ? arg : `'${arg}'`);

/** Funds the invented family, as the parent would have done earlier. */
async function setUpFamily(stack: Stack) {
  const ledger = createPgLedger(stack.ledgerPool);
  const service = createAgentService({
    store: new PgAgentStore(stack.storePool),
    ledger: createPgLedgerReader(stack.ledgerPool),
    model: noModel,
    starter: { start: () => Promise.reject(new Error('setup starts nothing')) },
  });
  const member = (firstName: string) =>
    service.saveMember(SENDER, { id: randomUUID(), firstName, aliases: [], removed: false });
  const steps = [
    await ledger.fundAllowance({
      idempotencyKey: randomUUID(),
      scope: SCOPE,
      currency: 'USDC',
      amount: FUNDED,
    }),
    await service.saveSettings(SENDER, {
      perPayoutLimit: 50_000_000n,
      perRecipientPeriodLimit: FUNDED,
      enabledRoutes: ['PARTNER'],
      rate: { paisePerUsdc: CONFIRMED_RATE },
    }),
    await member('Aarav'),
    await member('Priya'),
  ];
  for (const step of steps) if (!step.ok) throw new Error(`setup failed: ${step.error.kind}`);
  return ledger;
}

async function record(onExit: Cleanup): Promise<void> {
  const modelEnv = readModelSettings(process.env);
  const stack = await startStack(onExit);
  const ledger = await setUpFamily(stack);
  const partner = createMockPartner({ mode: 'strong', timeout: LOSE_REPLY });
  const http = await serveMockPartner(partner);
  onExit(() => http.close());
  const env = {
    DATABASE_URL: stack.url,
    PARTNER_URL: http.baseUrl,
    TEMPORAL_ADDRESS: stack.temporal.address,
    TEMPORAL_NAMESPACE: stack.temporal.namespace ?? 'default',
  };
  const paidOut = async () =>
    (await partner.store.listPayouts()).map((p) => [p.reference, p.amount, p.status]);

  /** Runs a command and shows it with what it printed. Only `propose` is given the key. */
  const show = async (command: string, ...args: string[]) => {
    const words = [command, '--sender', SENDER, ...args];
    const result = await runCli(words, command === 'propose' ? { ...env, ...modelEnv } : env);
    const printed = `${result.stderr}${result.stdout}`.trimEnd();
    write(`\n\`\`\`text\n$ cli ${words.map(quoted).join(' ')}\n${printed}\n\`\`\`\n`);
    return result;
  };
  const propose = async (message: string, amount: string) => {
    const { stdout } = await show('propose', '--message', message, '--amount', amount);
    return proposal.parse(JSON.parse(stdout));
  };
  const reaches = async (wanted: string) => {
    const deadline = Date.now() + STATE_WITHIN_MS;
    while (Date.now() < deadline) {
      const { stdout } = await runCli(['claims', '--sender', SENDER, '--format', 'json'], env);
      const [claim] = claims.parse(JSON.parse(stdout));
      if (claim?.state === wanted) return claim.claimId;
      await delay(100);
    }
    throw new Error(`the claim never became ${wanted}`);
  };

  const first = await startWorker(env);
  onExit(() => first.crash());

  write('## 1. A question is not a payout');
  const question = await propose('Did Aarav get his book money last month?', '25');
  deepStrictEqual(question.state, 'denied');
  // Not just any denial: a failed model call is one too.
  ok(question.reasons.includes('not_a_payout_request'));

  write('## 2. A request in plain words');
  const asked = await propose('send Aarav money for books', '25');
  deepStrictEqual(
    [asked.state, asked.recipient?.name, asked.reasons],
    ['awaiting_approval', 'Aarav', ['no_earlier_payout']],
  );
  const target = ['--proposal', asked.proposalId];
  const { stdout } = await runCli(['receipt', '--sender', SENDER, ...target], env);
  const served = attempts.parse(JSON.parse(stdout)).attempts.map((a) => a.modelId);
  write(`Model that answered: \`${served.join('`, `')}\`. It chose the person, not the amount.`);
  deepStrictEqual(await paidOut(), []);

  write('\n## 3. The parent approves');
  const approval = [...target, '--decision', asked.decisionId ?? ''];
  deepStrictEqual((await show('approve', ...approval)).code, 0);

  write('## 4. The worker is killed in the middle of the payment');
  const claimId = await reaches('payout_unknown');
  await first.crash();
  deepStrictEqual(await paidOut(), [[claimId, `${AMOUNT}`, 'paid']]);
  write('The mock partner has paid, but its reply was lost, and then the worker got `SIGKILL`.');
  write('Our side does not know whether the money left:');
  match((await show('claims')).stdout, /payout_unknown/);

  write('## 5. A new worker finishes the job');
  const second = await startWorker(env);
  onExit(() => second.stop());
  deepStrictEqual(await reaches('paid'), claimId);
  await show('claims');
  match((await show('approve', ...approval)).stderr, /^refused: NotWaiting$/m);

  deepStrictEqual(await paidOut(), [[claimId, `${AMOUNT}`, 'paid']]);
  const { released, reserved, unused } = await ledger.periodSummary(SCOPE);
  deepStrictEqual([released, reserved, unused], [AMOUNT, 0n, FUNDED - AMOUNT]);
  write('## Result');
  write('- The mock partner made **one** payout, for the approved claim and amount.');
  write(`- Books, in USDC base units: released ${released}, reserved ${reserved}, left ${unused}.`);
}

const INTRO = `# Recorded run

Written by \`pnpm --filter @allowance-vault/agent record\`, which checks every step and saves nothing
if one fails. The model is real (DeepSeek). The payout partner is a mock, the family is invented and
no real money moved. \`cli\` is short for \`pnpm --filter @allowance-vault/agent cli\`.
`;

const undo: (() => Promise<unknown>)[] = [];
try {
  await record((step) => void undo.push(step));
  await writeFile(OUTPUT, `${INTRO}\n${page.join('\n')}\n`);
  process.stdout.write(`\nwrote ${OUTPUT}\n`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const step of undo.toReversed()) {
    await step().catch((error: unknown) => {
      console.error('cleanup failed:', error);
      process.exitCode = 1;
    });
  }
}
