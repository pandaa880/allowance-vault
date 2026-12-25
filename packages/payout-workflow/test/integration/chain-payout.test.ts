import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPgLedger, createPgPool, migrate, type Ledger } from '@allowance-vault/ledger';
import { serveMockPartner } from '@allowance-vault/mock-partner';
import { ApplicationFailure, WorkflowFailedError } from '@temporalio/client';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  DefaultLogger,
  Runtime,
  type WorkflowBundle,
} from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { declineSignal, reconfirmUpdate } from '../../src/application/fx-consent.js';
import {
  partnerEventSignal,
  payoutStatusQuery,
  payoutWorkflow,
  type PayoutWorkflowInput,
} from '../../src/application/workflows.js';
import {
  CHAIN_ENDINGS,
  NEEDS_ATTENTION,
  payoutKeys,
  type ChainEnding,
  type PayoutResult,
  type PayoutTiming,
  type PayoutView,
} from '../../src/domain/payout.js';
import { payoutWorkflowId, workflowsPath } from '../../src/infrastructure/temporal.js';
import { chainCase, fakeChain, PAYEE, PERIOD_CAP, type ChainCase } from '../support/chain.js';
import {
  CONFIRMED_RATE,
  FAST,
  databaseUrl,
  scenario,
  startTemporal,
  startWorkerProcess,
  type ScenarioOptions,
  type WorkerProcess,
} from '../support/harness.js';

// Slice 3, the payout workflow in chain mode (ADR 0018, part B). The reserve of a claim on chain
// goes back only after the chain shows how the claim ended.

let env: TestWorkflowEnvironment;
let bundle: WorkflowBundle;
let dir: string;
let pool: ReturnType<typeof createPgPool>;
let ledger: Ledger;
/** Everything the workers logged, as text. */
const logged: string[] = [];

beforeAll(async () => {
  Runtime.install({
    logger: new DefaultLogger('DEBUG', ({ message, meta }) =>
      logged.push(
        `${message} ${JSON.stringify(meta, (_, v) => (typeof v === 'bigint' ? `${v}` : v))}`,
      ),
    ),
  });
  env = await startTemporal();
  bundle = await bundleWorkflowCode({ workflowsPath, logger: new DefaultLogger('ERROR') });
  dir = await mkdtemp(join(tmpdir(), 'chain-payout-'));
  pool = createPgPool(databaseUrl);
  await migrate(pool);
  ledger = createPgLedger(pool);
}, 180_000);

afterAll(async () => {
  await env?.teardown();
  await pool?.end();
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** A rate the default partner cannot match: the claim is held. */
const HELD_RATE = '9000';

type Setup = Partial<Omit<ScenarioOptions, 'env' | 'bundle' | 'ledger'>>;

function setup(options: Setup = {}) {
  const chain = fakeChain();
  const t = scenario({
    env,
    bundle,
    ledger,
    partner: { mode: 'strong' },
    chainClaims: chain.chainClaims,
    claimDetails: chain.claimDetails,
    ...options,
  });
  return { ...t, chain };
}
type Test = ReturnType<typeof setup>;

interface StartOptions {
  readonly rate?: string;
  readonly timing?: Partial<PayoutTiming>;
  readonly input?: Partial<PayoutWorkflowInput>;
}

const handleOf = ({ claim }: ChainCase) =>
  env.client.workflow.getHandle(payoutWorkflowId(claim.claimId));

async function start(t: Test, c: ChainCase, options: StartOptions = {}): Promise<void> {
  await env.client.workflow.start(payoutWorkflow, {
    workflowId: payoutWorkflowId(c.claim.claimId),
    taskQueue: t.taskQueue,
    args: [
      {
        claim: c.claim,
        confirmedRatePaisePerUsdc: options.rate ?? CONFIRMED_RATE,
        timing: { ...FAST, ...options.timing },
        chain: { claimAddress: c.address, periodCap: PERIOD_CAP },
        ...options.input,
      },
    ],
  });
}

const resultOf = (c: ChainCase): Promise<PayoutResult> => handleOf(c).result();
const viewOf = (c: ChainCase): Promise<PayoutView> => handleOf(c).query(payoutStatusQuery);

async function until(ready: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await ready())) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const inPhase = (c: ChainCase, phase: PayoutView['phase']) =>
  until(async () => (await viewOf(c)).phase === phase);

/** Lets the workflow ask the chain a few more times. */
async function afterMoreAsks(t: Test, count = 3): Promise<void> {
  const from = t.chain.asked();
  await until(() => t.chain.asked() >= from + count);
}

async function statusOf({ claim }: ChainCase) {
  const status = await ledger.claimStatus(claim.claimId);
  if (!status.ok) throw new Error(status.error.kind);
  return status.value.status;
}

async function expectReserved({ claim }: ChainCase): Promise<void> {
  expect(await ledger.periodSummary(claim.scope)).toMatchObject({
    reserved: BigInt(claim.amount),
    released: 0n,
  });
}

/** The reserve went back once: nothing held, nothing paid, the cap whole again. */
async function expectReturned({ claim }: ChainCase): Promise<void> {
  expect(await ledger.periodSummary(claim.scope)).toMatchObject({
    authorized: BigInt(PERIOD_CAP),
    reserved: 0n,
    released: 0n,
    unused: BigInt(PERIOD_CAP),
  });
  const { rows } = await pool.query(
    "SELECT count(*)::int AS n FROM ledger.transactions WHERE claim_id = $1 AND kind = 'release'",
    [claim.claimId],
  );
  expect(rows[0]?.n).toBe(1);
}

async function failureOf(c: ChainCase): Promise<ApplicationFailure> {
  const error: unknown = await resultOf(c).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  if (!(error instanceof WorkflowFailedError)) throw new Error('the workflow did not fail');
  if (!(error.cause instanceof ApplicationFailure)) throw new Error('not an application failure');
  return error.cause;
}

async function run<T>(t: Test, work: () => Promise<T>): Promise<T> {
  const worker = await t.newWorker();
  return worker.runUntil(work);
}

const failingPartner = { mode: 'strong', outcome: 'failed' } as const;
const shortHold = { policyId: 'short', policyVersion: 1, bandBps: 100, holdTtlMs: 500 };

describe('chain mode: paying', { timeout: 60_000 }, () => {
  it('funds the period to the cap, sends the payee under the claim address and settles', async () => {
    const t = setup();
    const c = chainCase();

    const result = await run(t, async () => {
      await start(t, c);
      return resultOf(c);
    });

    expect(result).toMatchObject({ outcome: 'paid', payCalls: 1 });
    expect(t.references).toEqual([c.address]);
    expect(t.payees).toEqual([PAYEE]);
    expect(await ledger.periodSummary(c.claim.scope)).toMatchObject({
      authorized: BigInt(PERIOD_CAP),
      released: BigInt(c.claim.amount),
      reserved: 0n,
    });
  });

  it('funds a shared period once for two claims', async () => {
    const t = setup();
    const allowance = chainCase().address;
    const [a, b] = [chainCase(1_000_000n, allowance), chainCase(2_000_000n, allowance)];

    await run(t, async () => {
      await Promise.all([start(t, a), start(t, b)]);
      await Promise.all([resultOf(a), resultOf(b)]);
    });

    expect(await ledger.periodSummary(a.claim.scope)).toMatchObject({
      authorized: BigInt(PERIOD_CAP),
      released: 3_000_000n,
    });
  });

  it('a partner `paid` settles even when the chain already says cancelled', async () => {
    const t = setup();
    const c = chainCase();
    t.chain.end(c.address, 'cancelled');

    const result = await run(t, async () => {
      await start(t, c);
      return resultOf(c);
    });

    expect(result).toMatchObject({ outcome: 'paid' });
    // Never asked after a definite answer.
    expect(t.chain.asked()).toBe(0);
  });
});

describe('chain mode: the reserve waits for the chain', { timeout: 60_000 }, () => {
  it.each(CHAIN_ENDINGS)('partner `failed`: held until the claim is %s', async (ending) => {
    const t = setup({ partner: failingPartner });
    const c = chainCase();

    const result = await run(t, async () => {
      await start(t, c);
      await inPhase(c, 'awaiting_chain');
      await afterMoreAsks(t);
      await expectReserved(c);
      expect(await statusOf(c)).toEqual({ state: 'failed', reason: 'partner_failed' });
      t.chain.end(c.address, ending);
      return resultOf(c);
    });

    expect(result).toMatchObject({ outcome: 'failed', payCalls: 1 });
    await expectReturned(c);
  });

  it.each(CHAIN_ENDINGS)('declined rate: held until the claim is %s', async (ending) => {
    const t = setup();
    const c = chainCase();

    const result = await run(t, async () => {
      await start(t, c, { rate: HELD_RATE });
      await inPhase(c, 'fx_hold');
      await handleOf(c).signal(declineSignal);
      await inPhase(c, 'awaiting_chain');
      await afterMoreAsks(t);
      await expectReserved(c);
      t.chain.end(c.address, ending);
      return resultOf(c);
    });

    expect(result).toEqual({ outcome: 'fx_declined', payCalls: 0 });
    await expectReturned(c);
  });

  it.each(CHAIN_ENDINGS)('expired hold: held until the claim is %s', async (ending) => {
    const t = setup({ quotePolicy: shortHold });
    const c = chainCase();

    const result = await run(t, async () => {
      await start(t, c, { rate: HELD_RATE });
      await inPhase(c, 'awaiting_chain');
      await expectReserved(c);
      t.chain.end(c.address, ending);
      return resultOf(c);
    });

    expect(result).toEqual({ outcome: 'fx_hold_expired', payCalls: 0 });
    await expectReturned(c);
  });

  it('ends cleanly when the reserve was already returned under the same key', async () => {
    const t = setup({ partner: failingPartner });
    const c = chainCase();

    await run(t, async () => {
      await start(t, c);
      await inPhase(c, 'awaiting_chain');
      const posted = await ledger.releaseClaim({
        ...c.claim,
        amount: BigInt(c.claim.amount),
        idempotencyKey: payoutKeys.release(c.claim.claimId),
      });
      expect(posted.ok).toBe(true);
      t.chain.end(c.address, 'refunded');
      expect(await resultOf(c)).toMatchObject({ outcome: 'failed' });
    });

    await expectReturned(c);
  });

  it('a signed `paid` while waiting keeps the reserve and stops for a human', async () => {
    const t = setup({ partner: failingPartner });
    const c = chainCase();

    const failure = await run(t, async () => {
      await start(t, c);
      await inPhase(c, 'awaiting_chain');
      await handleOf(c).signal(partnerEventSignal, { kind: 'paid', payoutId: 'po_other' });
      return failureOf(c);
    });

    expect(failure.type).toBe(NEEDS_ATTENTION.partner);
    await expectReserved(c);
  });

  it('warns once when the claim does not end, and still holds the reserve', async () => {
    const t = setup({ partner: failingPartner });
    const c = chainCase();
    const late = () =>
      logged.filter((l) => l.includes('has not ended on chain') && l.includes(c.claim.claimId));

    await run(t, async () => {
      await start(t, c, { timing: { endingLateMs: 300 } });
      await until(async () => (await viewOf(c)).stuck);
      await afterMoreAsks(t);
      expect(late()).toHaveLength(1);
      await expectReserved(c);
      t.chain.end(c.address, 'refunded');
      await resultOf(c);
    });

    await expectReturned(c);
  });

  it('a chain that cannot be read returns nothing, and ends nothing', async () => {
    const t = setup({ partner: failingPartner });
    const c = chainCase();
    t.chain.failNext(3);
    t.chain.end(c.address, 'refunded');

    await run(t, async () => {
      await start(t, c);
      await until(() => t.chain.asked() === 3);
      await expectReserved(c);
      expect(await resultOf(c)).toMatchObject({ outcome: 'failed' });
    });

    expect(t.chain.asked()).toBe(4);
    await expectReturned(c);
  });

  it('releases once after the worker is killed while waiting', async () => {
    const t = setup();
    const c = chainCase();
    const chainFile = join(dir, `${c.address}.json`);
    const bundlePath = join(dir, 'workflows.js');
    await writeFile(chainFile, '{}');
    await writeFile(bundlePath, bundle.code);
    const served = await serveMockPartner(t.partner);
    const options = {
      env,
      taskQueue: t.taskQueue,
      bundlePath,
      partnerUrl: served.baseUrl,
      chainFile,
    };
    let worker: WorkerProcess | undefined;
    try {
      worker = await startWorkerProcess(options);
      await start(t, c, { rate: HELD_RATE });
      await inPhase(c, 'fx_hold');
      await handleOf(c).signal(declineSignal);
      await inPhase(c, 'awaiting_chain');
      await worker.kill();
      await expectReserved(c);
      await writeFile(chainFile, JSON.stringify({ [c.address]: 'cancelled' }));
      worker = await startWorkerProcess(options);

      expect(await resultOf(c)).toMatchObject({ outcome: 'fx_declined' });
      await expectReturned(c);
    } finally {
      await worker?.kill();
      await served.close();
    }
  });
});

describe('chain mode: the claim ends on chain first', { timeout: 60_000 }, () => {
  const uncaptured: ChainEnding[] = ['rejected', 'cancelled', 'expired'];

  it.each(uncaptured)(
    'the partner answers 500 for good and the claim is %s: reserve back once, no INR',
    async (ending) => {
      const t = setup({ down: (kind) => kind !== 'quote', lostPayCalls: new Set([1, 2, 3]) });
      const c = chainCase();

      const result = await run(t, async () => {
        await start(t, c);
        await inPhase(c, 'payout_unknown');
        await expectReserved(c);
        t.chain.end(c.address, ending);
        return resultOf(c);
      });

      expect(result).toEqual({ outcome: 'ended_on_chain', payCalls: 1 });
      expect(await t.partner.store.listPayouts()).toHaveLength(0);
      expect(await statusOf(c)).toEqual({ state: 'failed', reason: 'ended_on_chain' });
      await expectReturned(c);
    },
  );

  it.each([
    ['failed', failingPartner],
    ['paid', { mode: 'strong' } as const],
  ])(
    '`refunded` while the partner is unknown releases nothing until it answers %s',
    async (answer, partner) => {
      let down = true;
      const t = setup({ partner, down: (kind) => down && kind !== 'quote' });
      const c = chainCase();

      const result = await run(t, async () => {
        await start(t, c);
        await inPhase(c, 'payout_unknown');
        t.chain.end(c.address, 'refunded');
        await afterMoreAsks(t);
        await expectReserved(c);
        expect(await statusOf(c)).toEqual({ state: 'payout_unknown' });
        down = false;
        return resultOf(c);
      });

      expect(result).toMatchObject({ outcome: answer, payCalls: 1 });
      if (answer === 'failed') await expectReturned(c);
    },
  );

  it.each([
    ['before the chain is read', false],
    ['while the chain is read', true],
  ])('a signed `paid` arriving %s beats `cancelled`', async (_when, inFlight) => {
    let down = true;
    const t = setup({ down: (kind) => down && kind !== 'quote' });
    const c = chainCase();

    const result = await run(t, async () => {
      await start(t, c);
      await inPhase(c, 'payout_unknown');
      const [payout] = await t.partner.store.listPayouts();
      const tell = () =>
        handleOf(c).signal(partnerEventSignal, { kind: 'paid', payoutId: payout?.id ?? '' });
      let told: Promise<void> | undefined;
      if (inFlight) {
        t.chain.during(() => (told ??= tell()));
        t.chain.end(c.address, 'cancelled');
        await until(() => told !== undefined);
      } else {
        await tell();
        t.chain.end(c.address, 'cancelled');
      }
      await expectReserved(c);
      down = false;
      return resultOf(c);
    });

    expect(result).toMatchObject({ outcome: 'paid', payCalls: 1 });
  });

  it('a signed `paid` during a hold beats `cancelled`: the reserve stays, a human decides', async () => {
    const t = setup();
    const c = chainCase();

    const failure = await run(t, async () => {
      await start(t, c, { rate: HELD_RATE });
      await inPhase(c, 'fx_hold');
      let told: Promise<void> | undefined;
      t.chain.during(
        () => (told ??= handleOf(c).signal(partnerEventSignal, { kind: 'paid', payoutId: 'po_x' })),
      );
      t.chain.end(c.address, 'cancelled');
      return failureOf(c);
    });

    expect(failure.type).toBe(NEEDS_ATTENTION.partner);
    await expectReserved(c);
  });

  it('unreadable chain while held and while the partner is down: goes on, then ends', async () => {
    const t = setup();
    const c = chainCase();
    t.chain.failNext(2);

    const result = await run(t, async () => {
      await start(t, c, { rate: HELD_RATE });
      await until(() => t.chain.asked() >= 2);
      expect((await viewOf(c)).phase).toBe('fx_hold');
      t.chain.end(c.address, 'expired');
      return resultOf(c);
    });

    expect(result).toEqual({ outcome: 'ended_on_chain', payCalls: 0 });
    await expectReturned(c);
  });

  it('cancelled while held: no pay call, reserve back once', async () => {
    const t = setup();
    const c = chainCase();

    const result = await run(t, async () => {
      await start(t, c, { rate: HELD_RATE });
      await inPhase(c, 'fx_hold');
      t.chain.end(c.address, 'cancelled');
      return resultOf(c);
    });

    expect(result).toEqual({ outcome: 'ended_on_chain', payCalls: 0 });
    expect(t.payees).toEqual([]);
    expect(await statusOf(c)).toEqual({ state: 'failed', reason: 'ended_on_chain' });
    await expectReturned(c);
  });

  it('reconfirmed after the claim expired: ends without a pay call', async () => {
    const t = setup();
    const c = chainCase();

    const result = await run(t, async () => {
      // The hold is not due to ask the chain before the family answers.
      await start(t, c, {
        rate: HELD_RATE,
        timing: { pollIntervalMs: 60_000, maxPollIntervalMs: 60_000 },
      });
      await inPhase(c, 'fx_hold');
      t.chain.end(c.address, 'expired');
      const shown = (await viewOf(c)).shownRatePaisePerUsdc ?? '';
      await handleOf(c).executeUpdate(reconfirmUpdate, { args: [{ ratePaisePerUsdc: shown }] });
      return resultOf(c);
    });

    expect(result).toEqual({ outcome: 'ended_on_chain', payCalls: 0 });
    await expectReturned(c);
  });

  it('no quote comes and the claim is cancelled: ends', async () => {
    const t = setup({ down: (kind) => kind === 'quote' });
    const c = chainCase();

    const result = await run(t, async () => {
      await start(t, c);
      await inPhase(c, 'reserving');
      t.chain.end(c.address, 'cancelled');
      return resultOf(c);
    });

    expect(result).toEqual({ outcome: 'ended_on_chain', payCalls: 0 });
    await expectReturned(c);
  });
});

describe('chain mode: what stops for a human', { timeout: 60_000 }, () => {
  it('missing payee details: nothing sent, the reserve stays', async () => {
    const t = setup({ claimDetails: { find: async () => null } });
    const c = chainCase();

    const failure = await run(t, async () => {
      await start(t, c);
      return failureOf(c);
    });

    expect(failure.message).toBe('no payee details for the claim');
    expect(t.references).toEqual([]);
    await expectReserved(c);
  });

  it.each([
    ['the claim id is not the address`s', { claim: { ...chainCase().claim } }],
    ['the address is not one', { chain: { claimAddress: 'nope', periodCap: PERIOD_CAP } }],
    [
      'the cap is not an amount',
      { chain: { claimAddress: chainCase().address, periodCap: '1.5' } },
    ],
  ])('refuses an input where %s, reserving nothing', async (_why, input) => {
    const t = setup();
    const c = chainCase();

    const failure = await run(t, async () => {
      await start(t, c, { input });
      return env.client.workflow
        .getHandle(payoutWorkflowId(c.claim.claimId))
        .result()
        .then(
          () => undefined,
          (error: unknown) => error,
        );
    });

    expect(failure).toBeInstanceOf(WorkflowFailedError);
    expect(t.references).toEqual([]);
    expect((await ledger.periodSummary(c.claim.scope)).reserved).toBe(0n);
  });

  it.each<[string, (c: ChainCase) => Partial<PayoutWorkflowInput>]>([
    [
      'the claim id is not the address`s',
      () => ({ chain: { claimAddress: chainCase().address, periodCap: PERIOD_CAP } }),
    ],
    ['the cap is not an amount', (c) => ({ chain: { claimAddress: c.address, periodCap: '1.5' } })],
    ['the cap is zero', (c) => ({ chain: { claimAddress: c.address, periodCap: '0' } })],
  ])('leaves no ledger row where %s', async (_why, inputOf) => {
    const t = setup();
    const c = chainCase();

    const failure = await run(t, async () => {
      await start(t, c, { input: inputOf(c) });
      return resultOf(c).then(
        () => undefined,
        (error: unknown) => error,
      );
    });

    // The activity's failure, wrapped by the workflow's.
    expect(failure).toMatchObject({ cause: { cause: { type: NEEDS_ATTENTION.input } } });
    expect(await ledger.claimStatus(c.claim.claimId)).toMatchObject({
      ok: false,
      error: { kind: 'UnknownClaim' },
    });
  });
});

/** Every string and payload in the run's exported history, as one text. */
async function historyText(c: ChainCase): Promise<string> {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') found.push(value);
    else if (value instanceof Uint8Array) found.push(Buffer.from(value).toString('utf8'));
    else if (typeof value === 'object' && value !== null) Object.values(value).forEach(walk);
  };
  walk((await handleOf(c).fetchHistory()).events);
  return found.join('\n');
}

describe('chain mode: the payee stays out of history, logs and errors', { timeout: 60_000 }, () => {
  const secrets = [PAYEE.details, 'okbank', PAYEE.saltHex];
  const leaky = new Error(`row ${PAYEE.details} ${PAYEE.saltHex}`);

  it.each<[string, Setup]>([
    ['a paid run', {}],
    ['a partner that echoes the payee', { refusalMessage: (payee) => JSON.stringify(payee) }],
    [
      'a details port that fails with the row',
      {
        claimDetails: { find: async () => Promise.reject(leaky) },
        timing: { notFoundWindowMs: 100 },
      },
    ],
    [
      'details the client refuses',
      { claimDetails: { find: async () => ({ ...PAYEE, saltHex: `${PAYEE.saltHex}ff` }) } },
    ],
  ])('%s', async (_name, options) => {
    const t = setup(options);
    const c = chainCase();
    const before = logged.length;

    const outcome = await run(t, async () => {
      await start(t, c, options.timing ? { timing: options.timing } : {});
      return resultOf(c).then(
        (result) => JSON.stringify(result),
        (error: unknown) => {
          const cause = error instanceof WorkflowFailedError ? error.cause : undefined;
          return `${cause?.message} ${cause?.stack}`;
        },
      );
    });

    const seen = [outcome, await historyText(c), ...logged.slice(before)].join('\n');
    expect(seen).toContain(c.claim.claimId);
    for (const secret of secrets) expect(seen).not.toContain(secret);
  });
});
