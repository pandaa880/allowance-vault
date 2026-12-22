import type { Pool, PoolClient } from 'pg';
import type { ClaimFactsQuery, LedgerReader } from '../../application/ports.js';
import { INITIAL_CLAIM_VIEW, statusOf, type ClaimFacts } from '../../domain/claims.js';
import { asError } from './pg-errors.js';
import { ledgerQueries, unitOfWork } from './queries.js';
import {
  parseClaimIdRows,
  parseClaimRows,
  parseClaimTransitionRows,
  parsePayoutPostingRows,
} from './rows.js';

async function idsToRead(client: PoolClient, query: ClaimFactsQuery): Promise<string[]> {
  const { rows } = await client.query(ledgerQueries.claimIdsSettledBetween, [
    query.bookedFrom,
    query.bookedTo,
  ]);
  return [...query.claimIds, ...parseClaimIdRows(rows).map((row) => row.claim_id)];
}

async function readFacts(client: PoolClient, query: ClaimFactsQuery): Promise<ClaimFacts[]> {
  const params = [await idsToRead(client, query)];
  const claims = parseClaimRows((await client.query(ledgerQueries.findClaims, params)).rows);
  const latest = parseClaimTransitionRows(
    (await client.query(ledgerQueries.latestClaimTransitions, params)).rows,
  );
  const postings = parsePayoutPostingRows(
    (await client.query(ledgerQueries.claimPayoutPostings, params)).rows,
  );
  const statuses = new Map(latest.map((row) => [row.claimId, statusOf(row)]));
  const postingsByClaim = Map.groupBy(postings, (posting) => posting.claimId);
  return claims.map((record) => {
    const own = postingsByClaim.get(record.claimId) ?? [];
    return {
      record,
      status: statuses.get(record.claimId) ?? INITIAL_CLAIM_VIEW.status,
      payouts: own
        .filter((p) => p.kind === 'settle')
        .map(({ payoutId, bookedAt }) => ({ payoutId, bookedAt })),
      refundedPayoutIds: own.filter((p) => p.kind === 'refund').map((p) => p.payoutId),
    };
  });
}

export class PgLedgerReader implements LedgerReader {
  constructor(private readonly pool: Pick<Pool, 'connect'>) {}

  async claimFacts(query: ClaimFactsQuery): Promise<readonly ClaimFacts[]> {
    const client = await this.pool.connect();
    let rollbackFailure: Error | undefined;
    try {
      await client.query(unitOfWork.beginSnapshot);
      const facts = await readFacts(client, query);
      await client.query(unitOfWork.commit);
      return facts;
    } catch (error) {
      await client.query(unitOfWork.rollback).catch((failure: unknown) => {
        rollbackFailure = asError(failure);
      });
      throw error;
    } finally {
      // A client whose ROLLBACK failed may still be inside a transaction: destroy it.
      client.release(rollbackFailure);
    }
  }
}
