import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createFakeClaimSource,
  type ClaimReleased,
  type FakeSourceKnobs,
} from '@allowance-vault/events';
import type { ClaimRecord, Ledger } from '@allowance-vault/ledger';
import {
  createMockPartner,
  MockPartnerClient,
  type FetchLike,
  type MockPartnerConfig,
} from '@allowance-vault/mock-partner';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import type { Worker, WorkflowBundle } from '@temporalio/worker';
import { z } from 'zod';
import type { QuotePolicy } from '../../src/domain/fx.js';
import type { PayoutClaim, PayoutTiming } from '../../src/domain/payout.js';
import { createPayoutActivities } from '../../src/application/activities.js';
import {
  createPayoutWorker,
  createTemporalClaimStarter,
} from '../../src/infrastructure/temporal.js';
import type { ChainClaims, ClaimDetails } from '../../src/application/ports.js';

/** The throwaway test Postgres from docker compose (same default as the ledger's tests). */
export const databaseUrl: string =
  process.env['DATABASE_URL'] ?? 'postgres://vault:vault@127.0.0.1:54329/vault_test';

/**
 * A local Temporal dev server. Uses `TEMPORAL_CLI_PATH` when set (a local install), otherwise the
 * SDK downloads the CLI once and caches it (CI).
 */
export function startTemporal(): Promise<TestWorkflowEnvironment> {
  const path = process.env['TEMPORAL_CLI_PATH'];
  return TestWorkflowEnvironment.createLocal(
    path ? { server: { executable: { type: 'existing-path', path } } } : {},
  );
}

/** Test timings: seconds, not minutes. The stuck limit is out of reach unless a test lowers it. */
export const FAST: PayoutTiming = {
  notFoundWindowMs: 5_000,
  pollIntervalMs: 200,
  stuckAfterMs: 60_000,
  submitTimeoutMs: 5_000,
  maxPollIntervalMs: 1_000,
  maxPayCalls: 3,
  reversalRetryCapMs: 500,
  endingLateMs: 60_000,
};

/** A claim of an unequal, recognisable amount in a freshly funded period of its own. */
export async function fundedClaim(ledger: Ledger, amount = 1_234_567n): Promise<PayoutClaim> {
  const scope = `period-${randomUUID()}`;
  const funded = await ledger.fundAllowance({
    idempotencyKey: randomUUID(),
    scope,
    currency: 'USDC',
    amount: 10_000_000n,
  });
  if (!funded.ok) throw new Error(`funding failed: ${funded.error.kind}`);
  return { claimId: randomUUID(), scope, currency: 'USDC', amount: amount.toString() };
}

/** What the default mock partner quotes (base 8512, spread 50 bps): the family confirmed it. */
export const CONFIRMED_RATE = '8469';

export const releasedEvent = (claim: PayoutClaim): ClaimReleased => ({ ...claim });

export interface WorkerProcessOptions {
  readonly env: TestWorkflowEnvironment;
  readonly taskQueue: string;
  readonly bundlePath: string;
  readonly partnerUrl: string;
  /** Chain mode: a JSON file of claim address to ending, read on each ask. */
  readonly chainFile?: string;
}

export interface WorkerProcess {
  /** Sends SIGKILL: no shutdown, no cleanup, the pay call in flight is simply gone. */
  kill(): Promise<void>;
}

const support = (file: string): string => fileURLToPath(new URL(file, import.meta.url));

/**
 * Runs a payout worker in a child Node process (see `worker-process.ts`) and resolves once it is
 * polling. Node runs the TypeScript sources itself: its type transform plus `ts-resolve.mjs`.
 */
export async function startWorkerProcess(options: WorkerProcessOptions): Promise<WorkerProcess> {
  const child = spawn(
    process.execPath,
    [
      '--experimental-transform-types',
      '--disable-warning=ExperimentalWarning',
      '--import',
      pathToFileURL(support('./ts-resolve.mjs')).href,
      support('./worker-process.ts'),
    ],
    {
      env: {
        ...process.env,
        TEMPORAL_ADDRESS: options.env.address,
        TEMPORAL_NAMESPACE: options.env.namespace ?? 'default',
        TASK_QUEUE: options.taskQueue,
        WORKFLOW_BUNDLE_PATH: options.bundlePath,
        PARTNER_URL: options.partnerUrl,
        DATABASE_URL: databaseUrl,
        ...(options.chainFile !== undefined ? { CHAIN_FILE: options.chainFile } : {}),
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  const exited = once(child, 'exit');
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('ready')) resolve();
    });
    void exited.then(([code]) => reject(new Error(`worker process exited early (${code})`)));
  });
  return {
    async kill() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGKILL');
      await exited;
    },
  };
}

export interface ScenarioOptions {
  readonly env: TestWorkflowEnvironment;
  readonly bundle: WorkflowBundle;
  readonly ledger: Ledger;
  readonly partner: MockPartnerConfig;
  readonly timing?: Partial<PayoutTiming>;
  readonly knobs?: FakeSourceKnobs;
  /** The period scope the reversal restores against; defaults to the claim's own scope. */
  readonly currentScopeFor?: (claim: ClaimRecord) => string | Promise<string>;
  /** Runs after each pay call reached the partner (and before the caller sees the reply). */
  readonly afterPayCall?: (call: number) => Promise<void>;
  /** The partner refuses every pay call as invalid, which no retry can fix. */
  readonly refusePayCalls?: boolean;
  /** Pay calls (1-based) lost on the way: the partner never sees them, the caller gets an error. */
  readonly lostPayCalls?: ReadonlySet<number>;
  /** The rate the family confirmed, for every claim of this setup. */
  readonly confirmedRate?: string;
  readonly quotePolicy?: QuotePolicy;
  /** Runs before each pay call reaches the partner (and before a lost one is dropped). */
  readonly beforePayCall?: (call: number) => Promise<void> | void;
  /** Runs after the partner answered a quote request. */
  readonly afterQuote?: (call: number) => Promise<void> | void;
  /** Runs before each enquiry reaches the partner. */
  readonly beforeEnquiry?: () => Promise<void>;
  /** Changes what the partner answered (a lying partner). */
  readonly rewrite?: (kind: 'quote' | 'pay' | 'enquiry', body: object) => object;
  /** Chain mode. The plain mock takes no payee, so it is kept in `payees` and not passed on. */
  readonly chainClaims?: ChainClaims;
  readonly claimDetails?: ClaimDetails;
  /** A queue of its own unless a test needs a certain one. */
  readonly taskQueue?: string;
  /** While it answers true, the partner does its work but every reply to us is a 500. */
  readonly down?: (kind: 'quote' | 'pay' | 'enquiry') => boolean;
  /** The partner refuses pay calls with this message. */
  readonly refusalMessage?: (payee: unknown) => string;
}

const jsonObject = z.record(z.string(), z.unknown());
const sentPayout = z.object({ quoteId: z.string().optional() });

export interface PayBody {
  readonly quoteId?: string;
  readonly idempotencyKey: string | null;
}

/**
 * One isolated payout setup: its own task queue, an in-process mock partner reached through an
 * injected `fetch` (no sockets: a `drop` fault surfaces as a transport error after the debit), the
 * fake source and a way to start workers.
 */
export function scenario(options: ScenarioOptions) {
  const { env, bundle, ledger, timing = FAST } = options;
  const taskQueue = options.taskQueue ?? `payouts-${randomUUID()}`;
  // A series per setup, so a test can name the quotes by number.
  const series = randomUUID();
  const quoteId = (n: number): string => `qt_${series}_${n}`;
  let quotesMade = 0;
  const partner = createMockPartner({
    ...options.partner,
    newQuoteId: () => quoteId((quotesMade += 1)),
  });

  let payCalls = 0;
  let quoteCalls = 0;
  const payBodies: PayBody[] = [];
  const payees: unknown[] = [];
  const references: string[] = [];
  const replied = async (
    kind: 'quote' | 'pay' | 'enquiry',
    response: Response,
  ): Promise<Response> => {
    if (!options.down?.(kind)) return rewritten(kind, response);
    const error = { code: 'internal_error', message: 'down' };
    return Response.json({ error }, { status: 500 });
  };
  /** The request without its payee, which is noted. */
  const withoutPayee = async (request: Request): Promise<Request> => {
    const { payee, ...body } = jsonObject.parse(await request.clone().json());
    references.push(String(body['reference']));
    if (payee === undefined) return request;
    payees.push(payee);
    return new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(body),
    });
  };
  const rewritten = async (
    kind: 'quote' | 'pay' | 'enquiry',
    response: Response,
  ): Promise<Response> => {
    if (!options.rewrite || !response.ok) return response;
    const body = jsonObject.parse(await response.json());
    return Response.json(options.rewrite(kind, body), { status: response.status });
  };
  const fetch: FetchLike = async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'POST') {
      await options.beforeEnquiry?.();
      return replied('enquiry', await partner.app.fetch(request));
    }
    if (new URL(request.url).pathname === '/quotes') {
      quoteCalls += 1;
      const response = await partner.app.fetch(request);
      await options.afterQuote?.(quoteCalls);
      return replied('quote', response);
    }
    payCalls += 1;
    const call = payCalls;
    const sent = sentPayout.parse(await request.clone().json());
    const forwarded = await withoutPayee(request);
    payBodies.push({
      ...(sent.quoteId !== undefined ? { quoteId: sent.quoteId } : {}),
      idempotencyKey: request.headers.get('idempotency-key'),
    });
    await options.beforePayCall?.(call);
    if (options.lostPayCalls?.has(call)) throw new TypeError('fetch failed: lost on the way');
    try {
      if (options.refusePayCalls) {
        const error = { code: 'validation_error', message: 'refused' };
        return Response.json({ error }, { status: 400 });
      }
      if (options.refusalMessage) {
        const error = { code: 'validation_error', message: options.refusalMessage(payees.at(-1)) };
        return Response.json({ error }, { status: 400 });
      }
      return await replied('pay', await partner.app.fetch(forwarded));
    } finally {
      await options.afterPayCall?.(call);
    }
  };
  const client = new MockPartnerClient({
    baseUrl: 'http://mock-partner.test',
    timeoutMs: 1_000,
    fetch,
  });
  const starter = createTemporalClaimStarter({
    client: env.client.workflow,
    taskQueue,
    timing,
    confirmedRateFor: () => options.confirmedRate ?? CONFIRMED_RATE,
  });
  const source = createFakeClaimSource({
    starter,
    ...(options.knobs ? { knobs: options.knobs } : {}),
  });

  return {
    taskQueue,
    partner,
    source,
    /** Every pay call sent, in order. */
    payBodies,
    /** What pay calls carried as payee, and the reference of each. */
    payees,
    references,
    quoteCalls: (): number => quoteCalls,
    /** The id of the partner's `n`th quote. */
    quoteId,
    /** The activities as a worker runs them, for calling one directly (as reconciliation would). */
    activities: createPayoutActivities({ ledger, partner: client }),
    newWorker: (): Promise<Worker> =>
      createPayoutWorker({
        connection: env.nativeConnection,
        taskQueue,
        workflowBundle: bundle,
        ledger,
        partner: client,
        currentScopeFor: options.currentScopeFor ?? ((claim) => claim.scope),
        ...(options.quotePolicy ? { quotePolicy: options.quotePolicy } : {}),
        ...(options.chainClaims ? { chainClaims: options.chainClaims } : {}),
        ...(options.claimDetails ? { claimDetails: options.claimDetails } : {}),
      }),
  };
}
