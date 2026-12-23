import { randomUUID } from 'node:crypto';
import { inspect as dump } from 'node:util';
import { describe, expect, it } from 'vitest';
import { InvalidIdentifier } from '../../src/domain/ids.js';
import { parseRequest } from '../../src/domain/request.js';
import { AgentDatabaseError } from '../../src/infrastructure/pg/database.js';
import { PgAgentStore } from '../../src/infrastructure/pg/pg-agent-store.js';
import { CHECK_VIOLATION, inspect } from '../support/sql.js';
import {
  decision,
  insertProposal,
  messageRequest,
  newProposal,
  newSender,
  storedProposal,
  useStore,
} from '../support/world.js';

const { pool, store } = useStore();

const SECRET = 'Zanzibar';

/** Everything an error carries: hidden properties, the stack and any cause. */
const serialised = (error: unknown): string =>
  `${dump(error, { depth: 10, showHidden: true })}${JSON.stringify(error)}`;

const failureOf = async (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe('identifiers are checked before any SQL', () => {
  const unreachable = new PgAgentStore({
    connect: () => Promise.reject(new Error('the database was reached')),
  });

  it.each(['', 'a b', `x'${SECRET}`, 'x'.repeat(129), 'é'])('senderId %j', async (senderId) => {
    const error = await failureOf(unreachable.withSenderLock(senderId, () => Promise.resolve()));
    expect(error).toBeInstanceOf(InvalidIdentifier);
    expect(serialised(error)).not.toContain(SECRET);
  });

  it.each(['', 'a b', `x'${SECRET}`, 'x'.repeat(129)])('requestId %j', async (requestId) => {
    const error = await failureOf(
      store.withSenderLock(newSender(), (tx) =>
        tx.insertOrFindProposal(newProposal({ requestId })),
      ),
    );
    expect(error).toBeInstanceOf(InvalidIdentifier);
    expect(serialised(error)).not.toContain(SECRET);
  });
});

describe('database errors carry no row values', () => {
  it('a refused proposal does not show its message', async () => {
    const error = await failureOf(
      store.withSenderLock(newSender(), (tx) =>
        insertProposal(
          tx,
          newProposal({ request: messageRequest({ message: SECRET, amount: 0n }) }),
        ),
      ),
    );
    expect(error).toBeInstanceOf(AgentDatabaseError);
    expect(error).toMatchObject({ code: CHECK_VIOLATION, constraint: 'proposals_amount_ck' });
    expect(serialised(error)).not.toContain(SECRET);
  });

  it('a refused decision does not show the recipient name', async () => {
    const target = await storedProposal(store);
    const row = decision(target.proposalId, 'denied', {
      recipient: { id: randomUUID(), name: SECRET },
      claimId: randomUUID(),
    });
    const error = await failureOf(
      store.withSenderLock(target.senderId, (tx) => tx.appendDecision(row)),
    );
    expect(error).toMatchObject({ constraint: 'decisions_claim_state_ck' });
    expect(serialised(error)).not.toContain(SECRET);
  });

  it('a value Postgres cannot parse is not echoed', async () => {
    const target = await storedProposal(store);
    const row = decision(target.proposalId, 'denied', { claimId: SECRET });
    const error = await failureOf(
      store.withSenderLock(target.senderId, (tx) => tx.appendDecision(row)),
    );
    expect(error).toBeInstanceOf(AgentDatabaseError);
    expect(serialised(error)).not.toContain(SECRET);
  });
});

describe('text Postgres cannot store', () => {
  const raw = 'a\u0000b\ud800c\udc00d \ud83d\ude00';
  const escaped = 'a\\u0000b\\ud800c\\udc00d \ud83d\ude00';

  it('is refused in a message before the insert', () => {
    const request = { kind: 'message', message: 'send\u0000money', amount: '1', route: 'PARTNER' };
    expect(parseRequest(request).ok).toBe(false);
  });

  it('is stored escaped in a model response and in facts', async () => {
    const target = await storedProposal(store);
    await store.withSenderLock(target.senderId, async (tx) => {
      await tx.addModelAttempt({
        proposalId: target.proposalId,
        attempt: 1,
        modelId: 'm',
        outcome: 'invalid',
        response: raw,
      });
      await tx.appendDecision(decision(target.proposalId, 'denied', { facts: { [raw]: [raw] } }));
    });
    const { rows } = await pool.query(inspect.attemptResponse, [target.proposalId]);
    expect(rows).toEqual([{ response: escaped }]);
    const { proposals } = await store.withSenderLock(target.senderId, (tx) => tx.readSnapshot());
    expect(proposals[0]?.decision?.facts).toEqual({ [escaped]: [escaped] });
  });
});
