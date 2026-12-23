import type { Result } from '@allowance-vault/ledger';
import type { Member } from '../domain/facts.js';
import type { MemberInput, MemberRejection } from '../domain/member.js';
import type { Policy } from '../domain/policy.js';
import type { AttemptOutcome, DecisionState } from '../domain/proposal.js';
import type { Reason, Verdict } from '../domain/reasons.js';
import type { PayoutRequest } from '../domain/request.js';
import type { Route } from '../domain/route.js';

export interface NewProposal {
  readonly proposalId: string;
  readonly requestId: string;
  readonly request: PayoutRequest;
  /** How long after "now" (database clock) a model answer is still accepted. */
  readonly deadlineMs: number;
}

export interface NewDecision {
  readonly decisionId: string;
  readonly proposalId: string;
  readonly state: DecisionState;
  /** Null when the parent rejected or it expired. */
  readonly verdict: Verdict | null;
  readonly reasons: readonly Reason[];
  readonly recipient: { readonly id: string; readonly name: string } | null;
  readonly route: Route | null;
  readonly period: string | null;
  /** The ledger scope the claim reserves against. */
  readonly scope: string | null;
  readonly policyHash: string | null;
  readonly policyVersion: number | null;
  /** Paise per USDC, as a digit string. */
  readonly rate: string | null;
  /** Exactly on `permitted`. */
  readonly claimId: string | null;
  /** What the gate read. A `bigint` is stored as a digit string. */
  readonly facts: Readonly<Record<string, unknown>>;
  /** Unix ms, from the snapshot's database clock. */
  readonly decidedAt: number;
  /** On a `permitted` after seq 1: the newest decision before it. Otherwise null. */
  readonly approvedDecisionId: string | null;
}

export interface StoredDecision extends NewDecision {
  readonly seq: number;
}

export interface StoredProposal {
  readonly proposalId: string;
  readonly requestId: string;
  readonly request: PayoutRequest;
  /** Unix ms, from the database clock. */
  readonly createdAt: number;
  readonly deadlineAt: number;
  /** The newest decision; null means `received`. */
  readonly decision: StoredDecision | null;
  /** `decidedAt` of seq 1, where approval expiry counts from; null while `received`. */
  readonly firstDecidedAt: number | null;
}

export interface ModelAttempt {
  readonly proposalId: string;
  /** 1 or 2. */
  readonly attempt: number;
  readonly modelId: string;
  readonly outcome: AttemptOutcome;
  /** What the model returned, as received; null when nothing came back. */
  readonly response: string | null;
}

export interface Snapshot {
  /** Unix ms, one reading of the database clock, taken under the lock. */
  readonly now: number;
  /** Removed members included; aliases hold every earlier name. */
  readonly members: readonly Member[];
  /** The newest policy, or null before the first save. */
  readonly policy: { readonly version: number; readonly policy: Policy } | null;
  readonly proposals: readonly StoredProposal[];
}

export type RequestMismatch = { readonly kind: 'RequestMismatch' };

/** One unit of work. Everything it reads and writes belongs to the locked sender. */
export interface AgentTx {
  /** `created: false` returns the stored proposal of the same request id and content. */
  insertOrFindProposal(
    proposal: NewProposal,
  ): Promise<Result<{ proposal: StoredProposal; created: boolean }, RequestMismatch>>;
  addModelAttempt(attempt: ModelAttempt): Promise<void>;
  /** Numbers the decision after the proposal's newest one. */
  appendDecision(decision: NewDecision): Promise<StoredDecision['seq']>;
  readSnapshot(): Promise<Snapshot>;
  saveMember(member: MemberInput): Promise<Result<void, MemberRejection>>;
  /** Returns the new version number. Throws on a policy `parsePolicy` rejects. */
  savePolicy(policy: Policy): Promise<number>;
  findPolicy(version: number): Promise<Policy | undefined>;
}

export interface AgentStore {
  /**
   * Runs `work` atomically while holding this sender's lock. It never runs `work` twice. It
   * resolves only after a real commit.
   */
  withSenderLock<T>(senderId: string, work: (tx: AgentTx) => Promise<T>): Promise<T>;
}
