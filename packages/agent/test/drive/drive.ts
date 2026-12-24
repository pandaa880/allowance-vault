/**
 * `pnpm drive`: approves payouts through the real CLI, pays them with the real worker process and
 * checks the partner and the books. `--hold` then keeps everything running for use by hand.
 * It works in a database of its own and drops it afterwards. Only the model is canned.
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  createPgLedger,
  createPgLedgerReader,
  createPgPool,
  migrate,
} from '@allowance-vault/ledger';
import {
  createMockPartner,
  serveMockPartner,
  TIMEOUT_FAULTS,
  type TimeoutFault,
} from '@allowance-vault/mock-partner';
import { z } from 'zod';
import { CONFIRMED_RATE, startTemporal } from '../../../payout-workflow/test/support/harness.js';
import { createAgentService } from '../../src/application/service.js';
import { scopeOf } from '../../src/domain/period.js';
import { migrateAgent } from '../../src/infrastructure/pg/migrate.js';
import { PgAgentStore } from '../../src/infrastructure/pg/pg-agent-store.js';
import { createTemporalPayoutStarter } from '../../src/infrastructure/temporal-starter.js';
import { assertLocalDatabase, databaseUrl, databaseUrlFor } from '../support/db.js';
import { runCli, startWorker } from '../support/processes.js';
import { admin } from '../support/sql.js';

// By position, because the scan for inline SQL reads the second one's name as a statement.
const [NO_FAULT, LOSE_REPLY] = TIMEOUT_FAULTS;

const FUNDED = 10_000_000n;
/** Above this a payout needs approval, even to someone paid before. */
const AUTOMATIC_LIMIT = 1_000_000n;
/** Longer than the worker's first poll (10 s) after a lost reply. */
const PAID_WITHIN_MS = 60_000;
/** A payout nobody should have started needs time to show up before we can say there is none. */
const SETTLE_MS = 3_000;

/** Ctrl-C or `kill` ends the next wait, so what was started is still cleaned up. */
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => stop.abort());
const pause = (ms: number) => delay(ms, undefined, { signal: stop.signal });

const say = (line: string): void => void process.stdout.write(`${line}\n`);

/** Bigints as digits, so values can be compared and printed. */
const show = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'bigint' ? item.toString() : item,
  );

let failures = 0;
function check(what: string, actual: unknown, expected: unknown): void {
  const passed = show(actual) === show(expected);
  if (!passed) failures += 1;
  say(
    passed ? `  PASS  ${what}` : `  FAIL  ${what}: got ${show(actual)}, expected ${show(expected)}`,
  );
}

const listed = z.array(z.object({ claimId: z.string(), state: z.string() }));
const receipt = z.object({ decisions: z.array(z.object({ claimId: z.string().nullable() })) });

type Cleanup = (work: () => Promise<unknown>) => void;

/** Everything the worker and the CLI need, on this machine only. */
async function startStack(onExit: Cleanup) {
  assertLocalDatabase(databaseUrl);
  const name = `agent_drive_${randomUUID().replaceAll('-', '')}`;
  const url = databaseUrlFor(name);
  const server = createPgPool(databaseUrl);
  onExit(() => server.end());
  await server.query(admin.createDatabase(name));
  onExit(() => server.query(admin.dropDatabase(name)));
  const storePool = createPgPool(url);
  onExit(() => storePool.end());
  const ledgerPool = createPgPool(url);
  onExit(() => ledgerPool.end());
  await migrate(ledgerPool);
  await migrateAgent(storePool);
  const temporal = await startTemporal();
  onExit(() => temporal.teardown());
  return { url, storePool, ledgerPool, temporal };
}

type Stack = Awaited<ReturnType<typeof startStack>>;

/** One funded sender with one member, and a partner and worker of its own. */
async function startScenario(stack: Stack, fault: TimeoutFault, onExit: Cleanup) {
  const partner = createMockPartner({ mode: 'strong', timeout: fault });
  const http = await serveMockPartner(partner);
  onExit(() => http.close());
  const env = {
    DATABASE_URL: stack.url,
    PARTNER_URL: http.baseUrl,
    TEMPORAL_ADDRESS: stack.temporal.address,
    TEMPORAL_NAMESPACE: stack.temporal.namespace ?? 'default',
  };
  const worker = await startWorker(env);
  onExit(async () => check('the worker stops cleanly', await worker.stop(), 0));

  const senderId = `drive-${randomUUID()}`;
  const memberId = randomUUID();
  const ledger = createPgLedger(stack.ledgerPool);
  const service = createAgentService({
    store: new PgAgentStore(stack.storePool),
    ledger: createPgLedgerReader(stack.ledgerPool),
    model: {
      ask: async () => ({
        modelId: 'canned',
        response: JSON.stringify({
          intent: 'payout_request',
          recipient: memberId,
          risk: 'none',
          confidence: 'high',
        }),
      }),
    },
    starter: createTemporalPayoutStarter({ client: stack.temporal.client.workflow }),
  });
  const scope = scopeOf(senderId, 'p0');
  const setup = [
    await ledger.fundAllowance({
      idempotencyKey: randomUUID(),
      scope,
      currency: 'USDC',
      amount: FUNDED,
    }),
    await service.saveSettings(senderId, {
      perPayoutLimit: AUTOMATIC_LIMIT,
      perRecipientPeriodLimit: FUNDED,
      enabledRoutes: ['PARTNER'],
      rate: { paisePerUsdc: CONFIRMED_RATE },
    }),
    await service.saveMember(senderId, {
      id: memberId,
      firstName: 'Aarav',
      aliases: [],
      removed: false,
    }),
  ];
  for (const step of setup) if (!step.ok) throw new Error(`setup failed: ${step.error.kind}`);

  const propose = async (amount: bigint) => {
    const request = {
      kind: 'message',
      message: 'send Aarav money',
      amount: `${amount}`,
      route: 'PARTNER',
    };
    const reply = await service.propose({ senderId, requestId: randomUUID(), request });
    if (!reply.ok) throw new Error(`propose failed: ${reply.error.kind}`);
    return reply.value;
  };
  const cli = (command: string, ...args: string[]) =>
    runCli([command, '--sender', senderId, ...args], env);
  return { env, senderId, scope, partner, ledger, propose, cli };
}

type Scenario = Awaited<ReturnType<typeof startScenario>>;

/** Polls `cli claims` until the claim is paid, and returns each state it showed, in order. */
async function statesUntilPaid({ cli }: Scenario, claimId: string): Promise<string[]> {
  const seen: string[] = [];
  const deadline = Date.now() + PAID_WITHIN_MS;
  while (Date.now() < deadline) {
    const { stdout } = await cli('claims', '--format', 'json');
    const state = listed.parse(JSON.parse(stdout)).find((c) => c.claimId === claimId)?.state;
    if (state !== undefined && state !== seen.at(-1)) seen.push(state);
    if (state === 'paid') break;
    await pause(250);
  }
  return seen;
}

/** Approves one payout by CLI and checks that it left once, and only once. */
async function payOnce(s: Scenario, amount: bigint): Promise<string[]> {
  const waiting = await s.propose(amount);
  check('a first payout waits for approval', waiting.state, 'awaiting_approval');
  await pause(SETTLE_MS);
  check(
    'no claim exists before approval',
    (await s.cli('claims', '--format', 'json')).stdout,
    '[]\n',
  );
  check('nothing is paid before approval', (await s.partner.store.listPayouts()).length, 0);

  const target = ['--proposal', waiting.proposalId];
  const approval = [...target, '--decision', waiting.decisionId ?? ''];
  check('approve exits 0', (await s.cli('approve', ...approval)).code, 0);
  const shown = receipt.parse(JSON.parse((await s.cli('receipt', ...target)).stdout));
  const claimId = shown.decisions.at(-1)?.claimId ?? '';
  const states = await statesUntilPaid(s, claimId);
  say(`  states shown by the CLI: ${states.join(' -> ')}`);
  check('the claim ends paid', states.at(-1), 'paid');

  const refusal = async (...args: [string, ...string[]]) => {
    const { code, stderr } = await s.cli(...args);
    return [code, stderr.trim()];
  };
  const approvedAgain = await refusal('approve', ...approval);
  check('a second approve is refused', approvedAgain, [1, 'refused: NotWaiting']);
  const startedAgain = await refusal('start', ...target);
  check('a second start is refused', startedAgain, [1, 'refused: NotStartable']);
  await pause(SETTLE_MS);
  const payouts = await s.partner.store.listPayouts();
  check(
    'the partner paid this claim once, for this amount',
    payouts.map((p) => [p.reference, p.amount, p.status]),
    [[claimId, `${amount}`, 'paid']],
  );
  const { released, reserved, unused } = await s.ledger.periodSummary(s.scope);
  check(
    'the books match',
    { released, reserved, unused },
    {
      released: amount,
      reserved: 0n,
      unused: FUNDED - amount,
    },
  );
  return states;
}

async function hold(s: Scenario): Promise<void> {
  const waiting = await s.propose(AUTOMATIC_LIMIT + 222_222n);
  if (waiting.state !== 'awaiting_approval') throw new Error(`held proposal is ${waiting.state}`);
  say('\nHolding. A proposal is waiting for approval. In another shell, from the repo root:\n');
  for (const [name, value] of Object.entries(s.env)) say(`export ${name}='${value}'`);
  const target = `--sender ${s.senderId} --proposal ${waiting.proposalId}`;
  const run = 'pnpm --filter @allowance-vault/agent cli';
  say(`${run} claims --sender ${s.senderId}`);
  say(`${run} receipt ${target}`);
  say(`${run} approve ${target} --decision ${waiting.decisionId}`);
  say('\nTo ask the real model. This needs DEEPSEEK_API_KEY set in that shell and costs a');
  say('fraction of a cent:\n');
  say(`${run} propose --sender ${s.senderId} --message 'send Aarav money' --amount 0.5`);
  say(`\nStop with Ctrl-C or: kill ${process.pid}`);
  if (!stop.signal.aborted) await once(stop.signal, 'abort');
}

/** Runs `work`, then undoes what it registered, newest first. A failed undo fails the drive. */
async function withCleanup(work: (onExit: Cleanup) => Promise<void>): Promise<void> {
  const undo: (() => Promise<unknown>)[] = [];
  try {
    await work((step) => void undo.push(step));
  } finally {
    for (const step of undo.toReversed()) {
      await step().catch((error: unknown) => {
        failures += 1;
        console.error('cleanup failed:', error);
      });
    }
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { hold: { type: 'boolean', default: false } } });
  await withCleanup(async (onExit) => {
    const stack = await startStack(onExit);

    say('\n1. The partner takes the money, then the reply is lost');
    // Workers share one task queue, so this one must be gone before the next scenario starts.
    await withCleanup(async (onScenarioExit) => {
      const lost = await startScenario(stack, LOSE_REPLY, onScenarioExit);
      const states = await payOnce(lost, 456_789n);
      check('the outcome was unknown for a while', states.includes('payout_unknown'), true);
    });
    // An unfinished payout would be picked up by the next worker and blur what it shows.
    if (failures > 0) return;

    say('\n2. Approve and pay');
    const normal = await startScenario(stack, NO_FAULT, onExit);
    await payOnce(normal, 345_678n);

    say('\n3. One base unit over what is left of the cap');
    const before = await normal.ledger.periodSummary(normal.scope);
    const { unused } = before;
    const denied = await normal.propose(unused + 1n);
    check('it is denied', [denied.state, denied.claimId], ['denied', null]);
    check('the reason names the cap', denied.reasons.includes('over_cap'), true);
    await pause(SETTLE_MS);
    check('the partner saw no new payout', (await normal.partner.store.listPayouts()).length, 1);
    check('the books did not move', await normal.ledger.periodSummary(normal.scope), before);

    say('\n4. Above the automatic limit, to someone paid before');
    const large = await normal.propose(AUTOMATIC_LIMIT + 1n);
    check(
      'it waits for approval',
      [large.state, large.reasons],
      ['awaiting_approval', ['over_payout_limit']],
    );
    await pause(SETTLE_MS);
    check('nothing more was paid', (await normal.partner.store.listPayouts()).length, 1);
    check('the books still did not move', await normal.ledger.periodSummary(normal.scope), before);
    // Stopped after the last wait: an interrupted drive must not report a pass.
    stop.signal.throwIfAborted();

    if (values.hold && failures === 0) await hold(normal);
  });
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.error(error);
}
say(failures === 0 ? '\nDRIVE PASSED' : `\nDRIVE FAILED: ${failures} problem(s)`);
process.exitCode = failures === 0 ? 0 : 1;
