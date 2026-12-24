import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createPgPool } from '@allowance-vault/ledger';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll } from 'vitest';
import type {
  AgentTx,
  NewDecision,
  NewProposal,
  StoredProposal,
} from '../../src/application/ports.js';
import type { PayoutRequest } from '../../src/domain/request.js';
import { migrateAgent } from '../../src/infrastructure/pg/migrate.js';
import { decisionParams } from '../../src/infrastructure/pg/params.js';
import { PgAgentStore, SENDER_LOCK_NAMESPACE } from '../../src/infrastructure/pg/pg-agent-store.js';
import { agentQueries, unitOfWork } from '../../src/infrastructure/pg/queries.js';
import { databaseUrl } from './db.js';
import { inspect } from './sql.js';

/** A migrated pool and a store, opened and closed around the test file. */
export function useStore(url: string = databaseUrl) {
  const pool = createPgPool(url);
  const store = new PgAgentStore(pool);
  beforeAll(async () => {
    await migrateAgent(pool);
  });
  afterAll(async () => {
    await pool.end();
  });
  return { pool, store };
}

/** Each test owns its sender, so test files can share one database. */
export const newSender = (): string => `sender-${randomUUID()}`;

export const messageRequest = (
  extra: Partial<Extract<PayoutRequest, { kind: 'message' }>> = {},
): PayoutRequest => ({
  kind: 'message',
  message: 'send Aarav money',
  amount: 100n,
  route: 'PARTNER',
  ...extra,
});

export const newProposal = (extra: Partial<NewProposal> = {}): NewProposal => ({
  proposalId: randomUUID(),
  requestId: randomUUID(),
  request: messageRequest(),
  deadlineMs: 60_000,
  ...extra,
});

export async function insertProposal(
  tx: AgentTx,
  proposal: NewProposal = newProposal(),
): Promise<StoredProposal> {
  const result = await tx.insertOrFindProposal(proposal);
  if (!result.ok) throw new Error(result.error.kind);
  return result.value.proposal;
}

/** A stored proposal of a new sender. */
export async function storedProposal(store: PgAgentStore) {
  const senderId = newSender();
  const proposal = await store.withSenderLock(senderId, (tx) => insertProposal(tx));
  return { senderId, proposalId: proposal.proposalId, requestId: proposal.requestId };
}

export type Target = Awaited<ReturnType<typeof storedProposal>>;

/** One payee for every decision, so an approval matches what it approves. */
const RECIPIENT = { id: randomUUID(), name: 'Aarav' };

/** What the gate says for each state. `permitted` is `auto`, which is valid at any seq. */
const GATE_RESULT = {
  awaiting_approval: { verdict: 'needs_approval', reasons: ['no_earlier_payout'] },
  permitted: { verdict: 'auto', reasons: [] },
  denied: { verdict: 'deny', reasons: ['over_cap'] },
  closed: { verdict: null, reasons: [] },
} as const;

/**
 * A complete, valid decision of the given state. A `permitted` after seq 1 also needs
 * `approvedDecisionId`, and `closed` can only come after seq 1.
 */
export function decision(
  proposalId: string,
  state: NewDecision['state'],
  extra: Partial<NewDecision> = {},
): NewDecision {
  const base: NewDecision = {
    decisionId: randomUUID(),
    proposalId,
    state,
    ...GATE_RESULT[state],
    recipient: RECIPIENT,
    route: 'PARTNER',
    period: '2027-01',
    scope: 'period-2027-01',
    policyHash: 'a'.repeat(64),
    policyVersion: 1,
    rate: '8450',
    claimId: state === 'permitted' ? randomUUID() : null,
    facts: { unusedCap: 1_000_000n },
    decidedAt: 1_800_000_000_000,
    approvedDecisionId: null,
  };
  return { ...base, ...extra };
}

/** The production insert with a chosen `seq`, skipping the repository and the sender lock. */
export const rawInsert = (
  db: Pick<PoolClient, 'query'>,
  target: Target,
  seq: number,
  row: NewDecision,
) => db.query(agentQueries.insertDecision, decisionParams(target.senderId, seq, row));

export const statesOf = async (pool: Pool, proposalId: string): Promise<unknown[]> =>
  (await pool.query(inspect.states, [proposalId])).rows;

export const rowsOf = async (pool: Pool, senderId: string): Promise<unknown> =>
  (await pool.query(inspect.senderRows, [senderId])).rows[0];

/** A promise a test settles by hand. */
export function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: () => resolve() };
}

/** Waits until `blocked()` is true or `work` has ended, whichever is first. */
async function untilBlockedOrDone(
  work: Promise<unknown>,
  blocked: () => Promise<boolean>,
): Promise<void> {
  const state = { done: false };
  const finish = () => {
    state.done = true;
  };
  void work.then(finish, finish);
  for (let attempt = 0; attempt < 400 && !state.done; attempt += 1) {
    if (await blocked()) return;
    await delay(10);
  }
}

const count = async (pool: Pool, sql: string, params: unknown[]): Promise<number> =>
  (await pool.query<{ n: number }>(sql, params)).rows[0]?.n ?? 0;

export const untilWaitingForSender = (pool: Pool, senderId: string, work: Promise<unknown>) =>
  untilBlockedOrDone(
    work,
    async () =>
      (await count(pool, inspect.senderLockWaiters, [SENDER_LOCK_NAMESPACE, senderId])) > 0,
  );

/** A committed `awaiting_approval` at seq 1, and how to build what follows it. */
export async function awaiting(pool: Pool, target: Target) {
  const first = decision(target.proposalId, 'awaiting_approval');
  await rawInsert(pool, target, 1, first);
  return { id: first.decisionId, after: following(target, first.decisionId) };
}

/** A decision that comes after `previous`, approving it when it permits. */
export const following =
  (target: Target, previous: string) =>
  (state: NewDecision['state'], extra: Partial<NewDecision> = {}): NewDecision =>
    decision(target.proposalId, state, {
      approvedDecisionId: state === 'permitted' ? previous : null,
      ...extra,
    });

const failureOf = (error: unknown) => {
  const field = (name: string): unknown =>
    typeof error === 'object' && error !== null ? Reflect.get(error, name) : undefined;
  return { code: field('code'), constraint: field('constraint'), message: field('message') };
};

/**
 * Two connections and no sender lock: the first inserts, the second inserts while the first is
 * still open, then the first commits. Returns 'both', or the error that refused the second.
 */
export async function race(
  pool: Pool,
  first: (client: PoolClient) => Promise<unknown>,
  second: (client: PoolClient) => Promise<unknown>,
  beginSecond: string = unitOfWork.begin,
): Promise<'both' | ReturnType<typeof failureOf>> {
  const a = await pool.connect();
  const b = await pool.connect();
  try {
    await a.query(unitOfWork.begin);
    await b.query(beginSecond);
    const pid = (await b.query<{ pid: number }>(inspect.backendPid)).rows[0]?.pid;
    await first(a);
    const pending = second(b).then(() => 'both' as const, failureOf);
    await untilBlockedOrDone(
      pending,
      async () => (await count(pool, inspect.waitingLocks, [pid])) > 0,
    );
    await a.query(unitOfWork.commit);
    const result = await pending;
    await b.query(result === 'both' ? unitOfWork.commit : unitOfWork.rollback);
    return result;
  } finally {
    a.release(true);
    b.release(true);
  }
}
