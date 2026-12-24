/** One run of the gate over one set of records, and the decision row it becomes. */
import { randomUUID } from 'node:crypto';
import type { PeriodFactsReader } from '@allowance-vault/ledger';
import { unusedCap } from '../domain/counting.js';
import type { ClaimFact, Facts, Member } from '../domain/facts.js';
import { decide, earlyDeny, type Decision } from '../domain/gate.js';
import type { ModelResult } from '../domain/model-answer.js';
import { periodAt, scopeOf } from '../domain/period.js';
import type { Policy } from '../domain/policy.js';
import type { DecisionState } from '../domain/proposal.js';
import type { Reason } from '../domain/reasons.js';
import type { PayoutRequest } from '../domain/request.js';
import type { NewDecision, Snapshot, StoredProposal } from './ports.js';

/** A decision before it has a state. Before the first policy save there is no period or policy. */
export interface GateResult extends Pick<
  NewDecision,
  | 'verdict'
  | 'reasons'
  | 'recipient'
  | 'route'
  | 'period'
  | 'scope'
  | 'policyHash'
  | 'policyVersion'
  | 'rate'
  | 'facts'
> {}

export interface Records {
  /** The one database clock reading every time and period of this decision uses. */
  readonly now: number;
  readonly members: readonly Member[];
  readonly current: {
    readonly policy: Policy;
    readonly version: number;
    readonly scope: string;
    readonly facts: Facts;
  } | null;
}

type Permitted = Omit<ClaimFact, 'status' | 'hasReserve' | 'reversed'>;

/** Every claim this sender ever permitted, as our own rows know it. */
function permittedClaims(proposals: readonly StoredProposal[]): Permitted[] {
  return proposals.flatMap(({ request, decision }) => {
    const { claimId, recipient, route, period } = decision ?? {};
    if (!claimId || !recipient || !route || !period) return [];
    const { amount } = request;
    const permittedAt = decision?.decidedAt ?? 0;
    return [{ claimId, recipientId: recipient.id, route, amount, period, permittedAt }];
  });
}

/**
 * Joins the snapshot with the ledger's figures. The caller holds the sender's lock, so no agent
 * row can change in between. The ledger can, which is why its unused cap and each claim's reserve
 * come from one ledger snapshot: a claim is then subtracted exactly once.
 */
export async function readRecords(
  ledger: PeriodFactsReader,
  senderId: string,
  { now, members, policy, proposals }: Snapshot,
): Promise<Records> {
  if (!policy) return { now, members, current: null };
  const period = periodAt(now, policy.firstSavedAt);
  const scope = scopeOf(senderId, period);
  const permitted = permittedClaims(proposals);
  const known = await ledger.periodFacts({ scope, claimIds: permitted.map((c) => c.claimId) });
  const byId = new Map(known.claims.map((claim) => [claim.claimId, claim]));
  const claims = permitted.map((claim): ClaimFact => {
    const seen = byId.get(claim.claimId);
    return {
      ...claim,
      status: seen?.state ?? null,
      hasReserve: seen?.hasReserve ?? false,
      reversed: seen?.reversed ?? false,
    };
  });
  const facts = { members, period, unusedCap: known.unused, claims };
  return {
    now,
    members,
    current: { policy: policy.policy, version: policy.version, scope, facts },
  };
}

/** Without a policy nothing is enabled and no rate is confirmed, so it is always a denial. */
function withoutPolicy(request: PayoutRequest, now: number): GateResult {
  let reasons: Reason[] = ['repeat_source_invalid'];
  let route = null;
  if (request.kind === 'message') {
    route = request.route;
    reasons =
      route === 'PARTNER' ? ['no_current_rate', 'route_not_available'] : ['route_not_available'];
  }
  return {
    verdict: 'deny',
    reasons,
    recipient: null,
    route,
    period: null,
    scope: null,
    policyHash: null,
    policyVersion: null,
    rate: null,
    facts: { now },
  };
}

function resultOf(decision: Decision, records: Records): GateResult {
  const { current, now } = records;
  if (!current) throw new Error('a gate decision needs a policy');
  const { policy, version, scope, facts } = current;
  const { verdict, reasons, recipient, route, period, policyHash } = decision;
  return {
    verdict,
    reasons,
    recipient,
    route,
    period,
    scope,
    policyHash,
    policyVersion: version,
    rate: policy.rate?.paisePerUsdc ?? null,
    facts: {
      now,
      ledgerUnusedCap: facts.unusedCap,
      unusedCap: unusedCap(facts),
      claims: facts.claims,
    },
  };
}

/** The full gate. A message without a model answer is a denial. */
export function runGate(
  records: Records,
  request: PayoutRequest,
  model: ModelResult | null,
): GateResult {
  const { current, now } = records;
  if (!current) return withoutPolicy(request, now);
  return resultOf(decide(request, model, current.facts, current.policy, now), records);
}

/** What can be decided with no model call, or null when the model must be asked. */
export function runEarlyGate(records: Records, request: PayoutRequest): GateResult | null {
  const { current, now } = records;
  if (!current || request.kind === 'repeat') return runGate(records, request, null);
  const denied = earlyDeny(request, current.facts, current.policy, now);
  return denied && resultOf(denied, records);
}

const STATE_OF = {
  auto: 'permitted',
  needs_approval: 'awaiting_approval',
  deny: 'denied',
} as const;

export const stateOf = (result: GateResult): DecisionState => STATE_OF[result.verdict ?? 'deny'];

/** A new claim id on every `permitted` decision, and on no other. */
export function newDecision(
  proposalId: string,
  state: DecisionState,
  result: GateResult,
  decidedAt: number,
  approvedDecisionId: string | null = null,
): NewDecision {
  return {
    ...result,
    decisionId: randomUUID(),
    proposalId,
    state,
    claimId: state === 'permitted' ? randomUUID() : null,
    decidedAt,
    approvedDecisionId,
  };
}
