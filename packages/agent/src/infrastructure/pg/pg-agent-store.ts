import { err, LockTimeout, ok, type Result } from '@allowance-vault/ledger';
import type { Pool } from 'pg';
import type {
  AgentStore,
  AgentTx,
  ModelAttempt,
  NewDecision,
  NewProposal,
  ProposalHistory,
  RequestMismatch,
  Snapshot,
  StoredProposal,
} from '../../application/ports.js';
import { assertId } from '../../domain/ids.js';
import { parseMember, type MemberInput, type MemberRejection } from '../../domain/member.js';
import { parsePolicy, type Policy } from '../../domain/policy.js';
import { requestHash } from '../../domain/request-hash.js';
import { databaseOf, sanitised, type Database } from './database.js';
import { decisionParams, escapeText, toJson } from './params.js';
import { agentQueries, unitOfWork } from './queries.js';
import {
  parseHistoryRows,
  parsePolicyRows,
  parseProposalRows,
  parseSenderIdRows,
  parseSeqRows,
  parseSnapshotRows,
  parseVersionRows,
} from './rows.js';

/** First int of the two-int sender locks (the ledger uses 7265 and 7266). */
export const SENDER_LOCK_NAMESPACE = 7267;

const LOCK_NOT_AVAILABLE = '55P03';

export interface PgAgentStoreOptions {
  /** Longest to wait for the sender's lock. */
  readonly lockTimeout?: string | undefined;
  readonly statementTimeout?: string | undefined;
  /** Longest a connection may sit idle inside an open transaction. */
  readonly idleInTransactionTimeout?: string | undefined;
}

const isLockTimeout = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === LOCK_NOT_AVAILABLE;

const DEFAULTS = {
  lockTimeout: '5s',
  statementTimeout: '15s',
  idleInTransactionTimeout: '30s',
} as const;

class PgAgentTx implements AgentTx {
  constructor(
    private readonly db: Database,
    private readonly senderId: string,
  ) {}

  async insertOrFindProposal({
    proposalId,
    requestId,
    request,
    deadlineMs,
  }: NewProposal): Promise<
    Result<{ proposal: StoredProposal; created: boolean }, RequestMismatch>
  > {
    assertId('requestId', requestId);
    const hash = requestHash(request);
    const message = request.kind === 'message' ? request : null;
    const { rowCount } = await this.db.query(agentQueries.insertProposal, [
      proposalId,
      this.senderId,
      requestId,
      hash,
      request.kind,
      message?.message ?? null,
      message?.route ?? null,
      request.kind === 'repeat' ? request.paymentId : null,
      request.amount.toString(),
      deadlineMs,
    ]);
    const { rows } = await this.db.query(agentQueries.findProposal, [this.senderId, requestId]);
    const [row] = parseProposalRows(rows);
    if (!row) throw new Error(`proposal of request ${requestId} vanished`);
    const { requestHash: storedHash, ...proposal } = row.proposal;
    if (storedHash !== hash) return err({ kind: 'RequestMismatch' });
    return ok({ proposal, created: rowCount === 1 });
  }

  async addModelAttempt(attempt: ModelAttempt): Promise<void> {
    const { rowCount } = await this.db.query(agentQueries.insertModelAttempt, [
      attempt.proposalId,
      this.senderId,
      attempt.attempt,
      escapeText(attempt.modelId),
      attempt.outcome,
      attempt.response === null ? null : escapeText(attempt.response),
    ]);
    this.assertOwnProposal(rowCount, attempt.proposalId);
  }

  async appendDecision(decision: NewDecision): Promise<number> {
    const next = await this.db.query(agentQueries.nextDecisionSeq, [decision.proposalId]);
    const seq = parseSeqRows(next.rows);
    const { rowCount } = await this.db.query(
      agentQueries.insertDecision,
      decisionParams(this.senderId, seq, decision),
    );
    this.assertOwnProposal(rowCount, decision.proposalId);
    return seq;
  }

  async readSnapshot(): Promise<Snapshot> {
    const { rows } = await this.db.query(agentQueries.readSnapshot, [this.senderId]);
    return parseSnapshotRows(rows);
  }

  async readHistory(proposalId: string): Promise<ProposalHistory | undefined> {
    const { rows } = await this.db.query(agentQueries.readHistory, [proposalId, this.senderId]);
    return parseHistoryRows(rows);
  }

  async saveMember(input: MemberInput): Promise<Result<void, MemberRejection>> {
    const parsed = parseMember(input);
    if (!parsed.ok) return parsed;
    const { id, firstName, aliases, removed } = parsed.value;
    await this.db.query(agentQueries.insertMemberVersion, [
      this.senderId,
      id,
      firstName,
      aliases,
      removed,
    ]);
    return ok(undefined);
  }

  async savePolicy(policy: Policy): Promise<number> {
    if (!parsePolicy(policy).ok) throw new Error('refusing to store an invalid policy');
    const { rows } = await this.db.query(agentQueries.insertPolicyVersion, [
      this.senderId,
      toJson(policy),
    ]);
    return parseVersionRows(rows);
  }

  async findPolicy(version: number): Promise<Policy | undefined> {
    const { rows } = await this.db.query(agentQueries.findPolicy, [this.senderId, version]);
    return parsePolicyRows(rows);
  }

  /** A proposal of another sender is not covered by the lock this unit of work holds. */
  private assertOwnProposal(rowCount: number | null, proposalId: string): void {
    if (rowCount !== 1) throw new Error(`no proposal ${proposalId} for this sender`);
  }
}

export class PgAgentStore implements AgentStore {
  private readonly options: Record<keyof PgAgentStoreOptions, string>;

  constructor(
    private readonly pool: Pick<Pool, 'connect'>,
    options: PgAgentStoreOptions = {},
  ) {
    this.options = {
      lockTimeout: options.lockTimeout ?? DEFAULTS.lockTimeout,
      statementTimeout: options.statementTimeout ?? DEFAULTS.statementTimeout,
      idleInTransactionTimeout:
        options.idleInTransactionTimeout ?? DEFAULTS.idleInTransactionTimeout,
    };
  }

  async senderIds(): Promise<string[]> {
    const client = await sanitised(() => this.pool.connect());
    try {
      const { rows } = await databaseOf(client).query(agentQueries.listSenderIds);
      return parseSenderIdRows(rows);
    } finally {
      client.release();
    }
  }

  async withSenderLock<T>(senderId: string, work: (tx: AgentTx) => Promise<T>): Promise<T> {
    assertId('senderId', senderId);
    const client = await sanitised(() => this.pool.connect());
    const db = databaseOf(client);
    let rollbackFailure: Error | undefined;
    try {
      await this.lock(db, senderId);
      const result = await work(new PgAgentTx(db, senderId));
      // Postgres answers COMMIT of a failed transaction with ROLLBACK, not with an error. If `work`
      // swallowed a failed statement, returning here would report an unsaved decision as saved.
      const { command } = await db.query(unitOfWork.commit);
      if (command !== unitOfWork.commit)
        throw new Error('the unit of work was rolled back, not committed');
      return result;
    } catch (error) {
      await client.query(unitOfWork.rollback).catch((failure: unknown) => {
        rollbackFailure = failure instanceof Error ? failure : new Error(String(failure));
      });
      throw error;
    } finally {
      // A client whose ROLLBACK failed may still be inside a transaction: destroy it.
      client.release(rollbackFailure);
    }
  }

  private async lock(db: Database, senderId: string): Promise<void> {
    await db.query(unitOfWork.begin);
    await db.query(unitOfWork.setTimeouts, [
      this.options.lockTimeout,
      this.options.statementTimeout,
      this.options.idleInTransactionTimeout,
    ]);
    try {
      await db.query(unitOfWork.senderLock, [SENDER_LOCK_NAMESPACE, senderId]);
    } catch (error) {
      if (isLockTimeout(error)) {
        throw new LockTimeout('gave up waiting for the sender lock', { cause: error });
      }
      throw error;
    }
  }
}
