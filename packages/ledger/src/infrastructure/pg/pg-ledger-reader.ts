import type { Pool, PoolClient } from 'pg';
import type { ClaimFactsQuery, LedgerReader } from '../../application/ports.js';
import {
  INITIAL_CLAIM_VIEW,
  statusOf,
  type BookedPayout,
  type ClaimFacts,
} from '../../domain/claims.js';
import { asError } from './pg-errors.js';
import { DEFAULTS, type PgLedgerOptions } from './pg-ledger-repository.js';
import { ledgerQueries, unitOfWork } from './queries.js';
import {
  parseClaimIdRows,
  parseClaimRows,
  parseClaimTransitionRows,
  parsePayoutPostingRows,
} from './rows.js';

async function idsToRead(client: PoolClient, query: ClaimFactsQuery): Promise<string[]> {
  const { rows } = await client.query(ledgerQueries.claimIdsPostedBetween, [
    query.bookedFrom,
    query.bookedTo,
  ]);
  return [...query.claimIds, ...parseClaimIdRows(rows).map((row) => row.claim_id)];
}

const bookedOfKind = (
  postings: ReturnType<typeof parsePayoutPostingRows>,
  kind: 'settle' | 'refund',
): BookedPayout[] =>
  postings.filter((p) => p.kind === kind).map(({ payoutId, bookedAt }) => ({ payoutId, bookedAt }));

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
      payouts: bookedOfKind(own, 'settle'),
      refunds: bookedOfKind(own, 'refund'),
    };
  });
}

export type PgLedgerReaderOptions = Pick<
  PgLedgerOptions,
  'lockTimeout' | 'statementTimeout' | 'idleInTransactionTimeout'
>;

export class PgLedgerReader implements LedgerReader {
  private readonly options: Required<PgLedgerReaderOptions>;

  constructor(
    private readonly pool: Pick<Pool, 'connect'>,
    options: PgLedgerReaderOptions = {},
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  async claimFacts(query: ClaimFactsQuery): Promise<readonly ClaimFacts[]> {
    const client = await this.pool.connect();
    let rollbackFailure: Error | undefined;
    try {
      await client.query(unitOfWork.beginSnapshot);
      await client.query(unitOfWork.setTimeouts, [
        this.options.lockTimeout,
        this.options.statementTimeout,
        this.options.idleInTransactionTimeout,
      ]);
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
