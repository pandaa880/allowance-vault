import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { unitOfWork } from '../../src/infrastructure/pg/queries.js';
import { attacks, inspect, LOCK_NOT_AVAILABLE } from '../support/sql.js';
import { decision, storedProposal, useStore } from '../support/world.js';

const { pool, store } = useStore();

/** A row in every table: a row-level guard never fires on an empty one. */
beforeAll(async () => {
  const { senderId, proposalId } = await storedProposal(store);
  await store.withSenderLock(senderId, async (tx) => {
    await tx.saveMember({
      id: '00000000-0000-4000-8000-00000000000a',
      firstName: 'Aarav',
      aliases: [],
      removed: false,
    });
    await tx.savePolicy({
      perPayoutLimit: 1n,
      perRecipientPeriodLimit: 1n,
      duplicateWindowMs: 1,
      rateTtlMs: 1,
      enabledRoutes: ['PARTNER'],
      rate: null,
    });
    await tx.addModelAttempt({
      proposalId,
      attempt: 1,
      modelId: 'm',
      outcome: 'failed',
      response: null,
    });
    await tx.appendDecision(decision(proposalId, 'denied'));
  });
});

/** Locks every agent table first, runs the attack, and always rolls back. */
async function attack(client: PoolClient, statement: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    await client.query(unitOfWork.begin);
    try {
      await client.query(attacks.lockAgentTablesNowait);
      await client.query(statement);
      return;
    } catch (error) {
      const busy =
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === LOCK_NOT_AVAILABLE;
      if (!busy || attempt >= 200) throw error;
    } finally {
      await client.query(unitOfWork.rollback);
    }
    await delay(25);
  }
}

describe('D8 every agent table is append-only', () => {
  it('the attack list covers UPDATE, DELETE and TRUNCATE on every table', async () => {
    const { rows } = await pool.query<{ table_name: string }>(inspect.agentTables);
    expect(rows).toHaveLength(5);
    for (const { table_name } of rows) {
      const verbs = attacks.mutations
        .filter((statement) => new RegExp(`agent\\.${table_name}\\b`).test(statement))
        .map((statement) => statement.split(' ')[0]);
      expect(verbs).toEqual(attacks.verbs);
    }
  });

  it.each(attacks.mutations)('refuses %s, also in replica mode', async (statement) => {
    const client = await pool.connect();
    try {
      await expect(attack(client, statement)).rejects.toThrow(/append-only/);
      await client.query(attacks.replicaModeOn);
      await expect(attack(client, statement)).rejects.toThrow(/append-only/);
    } finally {
      await client.query(attacks.replicaModeOff);
      client.release();
    }
  });
});
