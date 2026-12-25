import type { Pool, PoolClient } from 'pg';
import type {
  ClaimFactsQuery,
  ClaimReserveReader,
  ClaimTimes,
  ClaimTimesReader,
  LedgerReader,
  PeriodFacts,
  PeriodFactsQuery,
  PeriodFactsReader,
  ScopedClaimFacts,
  ScopedClaimsReader,
} from '../../application/ports.js';
import {
  INITIAL_CLAIM_VIEW,
  statusOf,
  type BookedPayout,
  type ClaimFacts,
} from '../../domain/claims.js';
import { summarize } from '../../domain/journal.js';
import { asError } from './pg-errors.js';
import { DEFAULTS, type PgLedgerOptions } from './pg-ledger-repository.js';
import { ledgerQueries, unitOfWork } from './queries.js';
import {
  parseClaimIdRows,
  parseClaimRows,
  parseClaimTimeRows,
  parseClockRows,
  parseClaimTransitionRows,
  parsePayoutPostingRows,
  parseReserveAndRefundRows,
  parseScopedClaimRows,
  parseTotalsPairRows,
  parseTotalsRows,
  totalsByKind,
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

async function readPeriodFacts(
  client: PoolClient,
  { scope, claimIds }: PeriodFactsQuery,
): Promise<PeriodFacts> {
  const totals = parseTotalsRows((await client.query(ledgerQueries.scopeTotals, [scope])).rows);
  const params = [claimIds];
  const claims = parseClaimRows((await client.query(ledgerQueries.findClaims, params)).rows);
  const latest = parseClaimTransitionRows(
    (await client.query(ledgerQueries.latestClaimTransitions, params)).rows,
  );
  const postings = parseReserveAndRefundRows(
    (await client.query(ledgerQueries.claimReserveAndRefund, params)).rows,
  );
  const states = new Map(latest.map((row) => [row.claimId, statusOf(row).state]));
  const posted = new Map(postings.map((row) => [row.claim_id, row]));
  return {
    unused: summarize(totalsByKind(totals)).unused,
    claims: claims.map(({ claimId }) => {
      const state = states.get(claimId) ?? INITIAL_CLAIM_VIEW.status.state;
      return {
        claimId,
        state,
        hasReserve: posted.get(claimId)?.has_reserve ?? false,
        reversed: state === 'reversed' || (posted.get(claimId)?.refunded ?? false),
      };
    }),
  };
}

async function readClaimTimes(
  client: PoolClient,
  claimIds: readonly string[],
): Promise<ClaimTimes> {
  const claims = parseClaimTimeRows(
    (await client.query(ledgerQueries.claimTimes, [claimIds])).rows,
  );
  // Read last, so no time in the answer is later than "now".
  const clock = parseClockRows((await client.query(ledgerQueries.readClock)).rows);
  return { nowMs: Number(clock.now_ms), claims };
}

async function readScopedClaims(
  client: PoolClient,
  scopePattern: string,
): Promise<ScopedClaimFacts[]> {
  const found = parseScopedClaimRows(
    (await client.query(ledgerQueries.claimsByScope, [scopePattern])).rows,
  );
  const claimIds = found.map((row) => row.claimId);
  // An empty booking window: only the claims asked for are read.
  const facts = await readFacts(client, { claimIds, bookedFrom: 0, bookedTo: 0 });
  const times = await readClaimTimes(client, claimIds);
  const sinceById = new Map(times.claims.map((claim) => [claim.claimId, claim.sinceMs]));
  const byId = new Map(found.map((row) => [row.claimId, row]));
  return facts.map((fact) => {
    const { claimId } = fact.record;
    const row = byId.get(claimId);
    const statusAt = sinceById.get(claimId);
    if (row === undefined || statusAt === undefined) throw new Error(`claim ${claimId} vanished`);
    const { openedAt, reserve, reservedAt, returnedAt } = row;
    return { ...fact, openedAt, statusAt, reserve, reservedAt, returnedAt };
  });
}

export type PgLedgerReaderOptions = Pick<
  PgLedgerOptions,
  'lockTimeout' | 'statementTimeout' | 'idleInTransactionTimeout'
>;

async function readClaimReserve(client: PoolClient, claimId: string): Promise<bigint> {
  const { rows } = await client.query(ledgerQueries.claimReservedTotals, [claimId]);
  const [row] = parseTotalsPairRows(rows);
  return BigInt(row?.debits ?? '0') - BigInt(row?.credits ?? '0');
}

export class PgLedgerReader
  implements
    LedgerReader,
    PeriodFactsReader,
    ClaimTimesReader,
    ClaimReserveReader,
    ScopedClaimsReader
{
  private readonly options: Required<PgLedgerReaderOptions>;

  constructor(
    private readonly pool: Pick<Pool, 'connect'>,
    options: PgLedgerReaderOptions = {},
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  claimFacts(query: ClaimFactsQuery): Promise<readonly ClaimFacts[]> {
    return this.inSnapshot((client) => readFacts(client, query));
  }

  claimsByScope({
    scopePattern,
  }: {
    readonly scopePattern: string;
  }): Promise<readonly ScopedClaimFacts[]> {
    return this.inSnapshot((client) => readScopedClaims(client, scopePattern));
  }

  periodFacts(query: PeriodFactsQuery): Promise<PeriodFacts> {
    return this.inSnapshot((client) => readPeriodFacts(client, query));
  }

  claimReserve(claimId: string): Promise<bigint> {
    return this.inSnapshot((client) => readClaimReserve(client, claimId));
  }

  claimTimes({ claimIds }: { readonly claimIds: readonly string[] }): Promise<ClaimTimes> {
    return this.inSnapshot((client) => readClaimTimes(client, claimIds));
  }

  private async inSnapshot<T>(read: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let rollbackFailure: Error | undefined;
    try {
      await client.query(unitOfWork.beginSnapshot);
      await client.query(unitOfWork.setTimeouts, [
        this.options.lockTimeout,
        this.options.statementTimeout,
        this.options.idleInTransactionTimeout,
      ]);
      const facts = await read(client);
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
