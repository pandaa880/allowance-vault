/**
 * Propose, approve, reject, sweep and the receipt. Each decision is read, taken and written under
 * the sender's lock; the model and the payout starter are only ever called after it is released.
 */
import { randomUUID } from 'node:crypto';
import { err, ok, type Result } from '@allowance-vault/ledger';
import { approvalOutcome } from '../domain/approval.js';
import { ID_PATTERN } from '../domain/ids.js';
import { isSenderId } from '../domain/period.js';
import type { DecisionState } from '../domain/proposal.js';
import type { Reason } from '../domain/reasons.js';
import { parseRequest, type PayoutRequest, type RequestRejection } from '../domain/request.js';
import {
  newDecision,
  readRecords,
  runEarlyGate,
  runGate,
  stateOf,
  type GateResult,
  type Records,
} from './gate-run.js';
import { askModel, parseResponse, type ModelCall } from './model-call.js';
import { startPayout, type StartOutcome } from './payout-starts.js';
import type {
  AgentServiceDeps,
  AgentTx,
  ModelInput,
  NewDecision,
  ProposalHistory,
  RequestMismatch,
  StoredDecision,
  StoredProposal,
} from './ports.js';
import { invalidIdentifier, type InvalidIdentifierRejection } from './settings.js';

export const DEFAULT_MODEL_TIMEOUT_MS = 20_000;
export const MAX_MODEL_TIMEOUT_MS = 60_000;
/** Added to both attempts' timeouts, so the deadline is longer than they are together. */
const DEADLINE_MARGIN_MS = 5_000;
/** How long after its first decision a proposal can still be approved. */
export const APPROVAL_WINDOW_MS = 24 * 60 * 60_000;

export interface ProposalView {
  readonly proposalId: string;
  readonly requestId: string;
  readonly state: DecisionState | 'received';
  /** What `approve` names. */
  readonly decisionId: string | null;
  readonly reasons: readonly Reason[];
  readonly recipient: StoredDecision['recipient'];
  readonly route: StoredDecision['route'];
  readonly claimId: string | null;
}

/** `start` is null unless this very call permitted the proposal. */
export interface ProposalReply extends ProposalView {
  readonly start: StartOutcome | null;
}

export type ApprovalRefusal =
  | InvalidIdentifierRejection
  | { readonly kind: 'UnknownProposal' | 'NotWaiting' | 'StaleDecision' }
  /** The refusal is stored; `proposal` shows what to look at now. */
  | { readonly kind: 'Expired' | 'Denied' | 'ChangedSinceShown'; readonly proposal: ProposalView };

const viewOf = (proposal: StoredProposal): ProposalView => ({
  proposalId: proposal.proposalId,
  requestId: proposal.requestId,
  state: proposal.decision?.state ?? 'received',
  decisionId: proposal.decision?.decisionId ?? null,
  reasons: proposal.decision?.reasons ?? [],
  recipient: proposal.decision?.recipient ?? null,
  route: proposal.decision?.route ?? null,
  claimId: proposal.decision?.claimId ?? null,
});

/** Appends the decision and returns the proposal as it now stands. */
async function store(
  tx: AgentTx,
  proposal: StoredProposal,
  decision: NewDecision,
): Promise<StoredProposal> {
  const seq = await tx.appendDecision(decision);
  return {
    ...proposal,
    decision: { ...decision, seq },
    firstDecidedAt: proposal.firstDecidedAt ?? decision.decidedAt,
  };
}

const decideNow = (
  tx: AgentTx,
  proposal: StoredProposal,
  result: GateResult,
  now: number,
): Promise<StoredProposal> =>
  store(tx, proposal, newDecision(proposal.proposalId, stateOf(result), result, now));

/** Called after the commit. Only a call that stored the `permitted` decision starts it. */
async function reply(
  deps: AgentServiceDeps,
  proposal: StoredProposal,
  permittedNow: boolean,
): Promise<ProposalReply> {
  const start =
    permittedNow && proposal.decision?.state === 'permitted'
      ? await startPayout(deps.starter, proposal)
      : null;
  return { ...viewOf(proposal), start };
}

type Opened =
  | { readonly ask: null; readonly proposal: StoredProposal; readonly decided: boolean }
  | { readonly ask: ModelInput; readonly proposal: StoredProposal };

const modelInput = (
  request: Extract<PayoutRequest, { kind: 'message' }>,
  { members }: Records,
): ModelInput => ({
  message: request.message,
  amount: request.amount.toString(),
  members: members
    .filter((m) => !m.removed)
    .map(({ id, firstName, aliases }) => ({ id, firstName, aliases })),
});

/** The first lock: stores the request, and decides whatever needs no model. */
async function open(
  { store: agent, ledger, modelTimeoutMs = DEFAULT_MODEL_TIMEOUT_MS }: AgentServiceDeps,
  senderId: string,
  requestId: string,
  request: PayoutRequest,
): Promise<Result<Opened, RequestMismatch>> {
  return agent.withSenderLock(senderId, async (tx): Promise<Result<Opened, RequestMismatch>> => {
    const found = await tx.insertOrFindProposal({
      proposalId: randomUUID(),
      requestId,
      request,
      deadlineMs: 2 * modelTimeoutMs + DEADLINE_MARGIN_MS,
    });
    if (!found.ok) return found;
    const { proposal, created } = found.value;
    if (!created && proposal.decision) return ok({ ask: null, proposal, decided: false });
    const records = await readRecords(ledger, senderId, await tx.readSnapshot());
    if (!created) {
      // Someone else is asking the model, or died doing it.
      if (records.now < proposal.deadlineAt) return ok({ ask: null, proposal, decided: false });
      const denied = runGate(records, request, null);
      return ok({
        ask: null,
        proposal: await decideNow(tx, proposal, denied, records.now),
        decided: true,
      });
    }
    const early = runEarlyGate(records, request);
    if (early) {
      const decided = await decideNow(tx, proposal, early, records.now);
      return ok({ ask: null, proposal: decided, decided: true });
    }
    if (request.kind !== 'message') throw new Error('a repeat is always decided at once');
    return ok({ ask: modelInput(request, records), proposal });
  });
}

/**
 * The second lock: the answer counts only if nothing was decided meanwhile and the clock is still
 * before the deadline. Past it, the request is denied whatever the model said.
 */
async function conclude(
  { store: agent, ledger }: AgentServiceDeps,
  senderId: string,
  requestId: string,
  request: PayoutRequest,
  { answer, attempts }: ModelCall,
): Promise<{ proposal: StoredProposal; decided: boolean }> {
  return agent.withSenderLock(senderId, async (tx) => {
    const snapshot = await tx.readSnapshot();
    const proposal = snapshot.proposals.find((p) => p.requestId === requestId);
    if (!proposal) throw new Error('the stored proposal vanished');
    if (proposal.decision) return { proposal, decided: false };
    const records = await readRecords(ledger, senderId, snapshot);
    for (const attempt of attempts) {
      await tx.addModelAttempt({ ...attempt, proposalId: proposal.proposalId });
    }
    const inTime = records.now < proposal.deadlineAt;
    const result = runGate(records, request, inTime ? answer : null);
    return { proposal: await decideNow(tx, proposal, result, records.now), decided: true };
  });
}

export async function propose(
  deps: AgentServiceDeps,
  input: { readonly senderId: string; readonly requestId: string; readonly request: unknown },
): Promise<Result<ProposalReply, RequestRejection | RequestMismatch | InvalidIdentifierRejection>> {
  const { senderId, requestId } = input;
  if (!isSenderId(senderId) || !ID_PATTERN.test(requestId)) return invalidIdentifier;
  const parsed = parseRequest(input.request);
  if (!parsed.ok) return parsed;
  const request = parsed.value;
  const opened = await open(deps, senderId, requestId, request);
  if (!opened.ok) return opened;
  const first = opened.value;
  if (first.ask === null) return ok(await reply(deps, first.proposal, first.decided));
  const timeoutMs = deps.modelTimeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  const call = await askModel(deps.model, first.ask, timeoutMs);
  const { proposal, decided } = await conclude(deps, senderId, requestId, request, call);
  return ok(await reply(deps, proposal, decided));
}

/** The parent rejected it, or its time ran out. What it was about is kept for the receipt. */
function closing(
  { proposalId }: StoredProposal,
  seen: StoredDecision,
  now: number,
  closedBy: 'rejected' | 'expired',
): NewDecision {
  return {
    ...newDecision(proposalId, 'closed', { ...seen, verdict: null, reasons: [] }, now),
    facts: { now, closedBy },
  };
}

const isExpired = (proposal: StoredProposal, now: number): boolean =>
  now - (proposal.firstDecidedAt ?? now) >= APPROVAL_WINDOW_MS;

/** The model is not asked again: the gate re-reads the answer the parent's decision came from. */
async function storedAnswer(tx: AgentTx, { proposalId, request }: StoredProposal) {
  if (request.kind === 'repeat') return null;
  const history = await tx.readHistory(proposalId);
  const response = history?.attempts.find((a) => a.outcome === 'valid')?.response;
  return response ? parseResponse(response) : null;
}

/** Permits only exactly what `seen` showed. Anything else is stored and must be approved again. */
function approvalDecision(
  proposal: StoredProposal,
  seen: StoredDecision,
  fresh: GateResult,
  now: number,
): NewDecision {
  const { amount } = proposal.request;
  const subject = ({ verdict, ...rest }: GateResult | StoredDecision) => ({
    verdict: verdict ?? 'deny',
    reasons: rest.reasons,
    amount,
    route: rest.route,
    recipient: rest.recipient,
    period: rest.period ?? '',
    policyHash: rest.policyHash ?? '',
  });
  let outcome = approvalOutcome(subject(seen), subject(fresh));
  // The database also holds the approval to these, and a re-saved equal policy changes one.
  const moved =
    seen.policyVersion !== fresh.policyVersion ||
    seen.scope !== fresh.scope ||
    seen.rate !== fresh.rate;
  if (outcome === 'permitted' && moved) outcome = 'awaiting_approval';
  const approved = outcome === 'permitted' ? seen.decisionId : null;
  return newDecision(proposal.proposalId, outcome, fresh, now, approved);
}

/** The proposal, if it is this sender's and waiting for a parent. */
async function waiting(tx: AgentTx, proposalId: string) {
  const snapshot = await tx.readSnapshot();
  const proposal = snapshot.proposals.find((p) => p.proposalId === proposalId);
  if (!proposal) return err({ kind: 'UnknownProposal' } as const);
  const seen = proposal.decision;
  if (seen?.state !== 'awaiting_approval') return err({ kind: 'NotWaiting' } as const);
  return ok({ snapshot, proposal, seen });
}

export async function approve(
  deps: AgentServiceDeps,
  senderId: string,
  proposalId: string,
  decisionId: string,
): Promise<Result<ProposalReply, ApprovalRefusal>> {
  if (!isSenderId(senderId)) return invalidIdentifier;
  const taken = await deps.store.withSenderLock(senderId, async (tx) => {
    const found = await waiting(tx, proposalId);
    if (!found.ok) return found;
    const { snapshot, proposal, seen } = found.value;
    if (seen.decisionId !== decisionId) return err({ kind: 'StaleDecision' } as const);
    const { now } = snapshot;
    if (isExpired(proposal, now)) {
      const closed = await store(tx, proposal, closing(proposal, seen, now, 'expired'));
      return ok(closed);
    }
    const records = await readRecords(deps.ledger, senderId, snapshot);
    const fresh = runGate(records, proposal.request, await storedAnswer(tx, proposal));
    return ok(await store(tx, proposal, approvalDecision(proposal, seen, fresh, now)));
  });
  if (!taken.ok) return taken;
  const stored = taken.value;
  const view = viewOf(stored);
  if (view.state === 'closed') return err({ kind: 'Expired', proposal: view });
  if (view.state === 'denied') return err({ kind: 'Denied', proposal: view });
  if (view.state !== 'permitted') return err({ kind: 'ChangedSinceShown', proposal: view });
  return ok(await reply(deps, stored, true));
}

export async function reject(
  deps: AgentServiceDeps,
  senderId: string,
  proposalId: string,
): Promise<Result<ProposalView, ApprovalRefusal>> {
  if (!isSenderId(senderId)) return invalidIdentifier;
  return deps.store.withSenderLock(senderId, async (tx) => {
    const found = await waiting(tx, proposalId);
    if (!found.ok) return found;
    const { snapshot, proposal, seen } = found.value;
    const row = closing(proposal, seen, snapshot.now, 'rejected');
    return ok(viewOf(await store(tx, proposal, row)));
  });
}

export interface SweepReport {
  /** Proposal ids. */
  readonly denied: string[];
  readonly closed: string[];
}

/** The timer: works from stored rows alone, so a restart loses nothing. */
export async function sweep(
  deps: AgentServiceDeps,
  senderId: string,
): Promise<Result<SweepReport, InvalidIdentifierRejection>> {
  if (!isSenderId(senderId)) return invalidIdentifier;
  return deps.store.withSenderLock(senderId, async (tx) => {
    const snapshot = await tx.readSnapshot();
    const records = await readRecords(deps.ledger, senderId, snapshot);
    const report: SweepReport = { denied: [], closed: [] };
    for (const proposal of snapshot.proposals) {
      const { decision, proposalId } = proposal;
      if (!decision && records.now >= proposal.deadlineAt) {
        await decideNow(tx, proposal, runGate(records, proposal.request, null), records.now);
        report.denied.push(proposalId);
      } else if (decision?.state === 'awaiting_approval' && isExpired(proposal, records.now)) {
        await store(tx, proposal, closing(proposal, decision, records.now, 'expired'));
        report.closed.push(proposalId);
      }
    }
    return ok(report);
  });
}

export interface Receipt extends ProposalHistory {
  readonly proposalId: string;
  readonly requestId: string;
  readonly request: PayoutRequest;
  /** Unix ms. */
  readonly createdAt: number;
}

export async function receipt(
  deps: AgentServiceDeps,
  senderId: string,
  proposalId: string,
): Promise<Result<Receipt, InvalidIdentifierRejection | { readonly kind: 'UnknownProposal' }>> {
  if (!isSenderId(senderId)) return invalidIdentifier;
  return deps.store.withSenderLock(senderId, async (tx) => {
    const { proposals } = await tx.readSnapshot();
    const proposal = proposals.find((p) => p.proposalId === proposalId);
    const history = proposal && (await tx.readHistory(proposalId));
    if (!proposal || !history) return err({ kind: 'UnknownProposal' } as const);
    const { requestId, request, createdAt } = proposal;
    return ok({ proposalId, requestId, request, createdAt, ...history });
  });
}
