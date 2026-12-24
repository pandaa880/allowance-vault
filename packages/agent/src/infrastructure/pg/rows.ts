import { z } from 'zod';
import type {
  ProposalHistory,
  Snapshot,
  StoredDecision,
  StoredProposal,
} from '../../application/ports.js';
import type { Member } from '../../domain/facts.js';
import { currentMember } from '../../domain/member.js';
import { parsePolicy, type Policy } from '../../domain/policy.js';
import { ATTEMPT_OUTCOMES, DECISION_STATES } from '../../domain/proposal.js';
import { APPROVAL_REASONS, DENY_REASONS, VERDICTS } from '../../domain/reasons.js';
import { ROUTES } from '../../domain/route.js';

/** Every row is parsed, never trusted: a row that does not match throws here. */

const digits = z.string().regex(/^\d+$/);
const amount = digits.transform((text) => BigInt(text));
const unixMs = digits.transform(Number);

const storedPolicy = z
  .object({
    perPayoutLimit: amount,
    perRecipientPeriodLimit: amount,
    duplicateWindowMs: z.number(),
    rateTtlMs: z.number(),
    enabledRoutes: z.array(z.string()),
    rate: z.unknown(),
  })
  .strict();

/** The stored JSON holds limits as digit strings; the domain's own rules then check the rest. */
function parseStoredPolicy(input: unknown): Policy {
  const parsed = parsePolicy(storedPolicy.parse(input));
  if (!parsed.ok) throw new Error('stored policy is invalid');
  return parsed.value;
}

const decisionRow = z
  .object({
    decision_id: z.string(),
    proposal_id: z.string(),
    seq: z.number().int().positive(),
    state: z.enum(DECISION_STATES),
    verdict: z.enum(VERDICTS).nullable(),
    reasons: z.array(z.enum([...DENY_REASONS, ...APPROVAL_REASONS])),
    recipient_id: z.string().nullable(),
    recipient_name: z.string().nullable(),
    route: z.enum(ROUTES).nullable(),
    period: z.string().nullable(),
    scope: z.string().nullable(),
    policy_hash: z.string().nullable(),
    policy_version: z.number().int().positive().nullable(),
    rate: digits.nullable(),
    claim_id: z.string().nullable(),
    facts: z.record(z.string(), z.unknown()),
    decided_at_ms: unixMs,
    approved_decision_id: z.string().nullable(),
  })
  .transform((r): StoredDecision => ({
    decisionId: r.decision_id,
    proposalId: r.proposal_id,
    seq: r.seq,
    state: r.state,
    verdict: r.verdict,
    reasons: r.reasons,
    recipient:
      r.recipient_id === null || r.recipient_name === null
        ? null
        : { id: r.recipient_id, name: r.recipient_name },
    route: r.route,
    period: r.period,
    scope: r.scope,
    policyHash: r.policy_hash,
    policyVersion: r.policy_version,
    rate: r.rate,
    claimId: r.claim_id,
    facts: r.facts,
    decidedAt: r.decided_at_ms,
    approvedDecisionId: r.approved_decision_id,
  }));

const proposalFields = {
  proposal_id: z.string(),
  request_id: z.string(),
  request_hash: z.string(),
  amount,
  created_at_ms: unixMs,
  deadline_at_ms: unixMs,
  decision: decisionRow.nullable(),
  first_decided_at_ms: unixMs.nullable(),
};

const proposalRow = z
  .discriminatedUnion('kind', [
    z.object({
      ...proposalFields,
      kind: z.literal('message'),
      message: z.string(),
      route: z.enum(ROUTES),
    }),
    z.object({ ...proposalFields, kind: z.literal('repeat'), payment_id: z.string() }),
  ])
  .transform((r): StoredProposal & { requestHash: string } => ({
    proposalId: r.proposal_id,
    requestId: r.request_id,
    requestHash: r.request_hash,
    request:
      r.kind === 'message'
        ? { kind: r.kind, message: r.message, amount: r.amount, route: r.route }
        : { kind: r.kind, paymentId: r.payment_id, amount: r.amount },
    createdAt: r.created_at_ms,
    deadlineAt: r.deadline_at_ms,
    decision: r.decision,
    firstDecidedAt: r.first_decided_at_ms,
  }));

const memberRow = z.object({
  member_id: z.string(),
  first_name: z.string(),
  aliases: z.array(z.string()),
  removed: z.boolean(),
});

/** Rows arrive ordered by member, then version. */
function toMembers(rows: readonly z.infer<typeof memberRow>[]): Member[] {
  const versions = new Map<string, [Member, ...Member[]]>();
  for (const row of rows) {
    const version: Member = {
      id: row.member_id,
      firstName: row.first_name,
      aliases: row.aliases,
      removed: row.removed,
    };
    const earlier = versions.get(row.member_id);
    if (earlier) earlier.push(version);
    else versions.set(row.member_id, [version]);
  }
  return [...versions.values()].map(currentMember);
}

const snapshotRow = z.object({
  snapshot: z.object({
    now: unixMs,
    members: z.array(memberRow).transform(toMembers),
    policy: z
      .object({
        version: z.number().int().positive(),
        policy: z.unknown().transform(parseStoredPolicy),
        first_saved_at_ms: unixMs,
      })
      .transform(({ first_saved_at_ms: firstSavedAt, ...rest }) => ({ ...rest, firstSavedAt }))
      .nullable(),
    proposals: z.array(proposalRow),
  }),
});

export const parseProposalRows = (rows: unknown) =>
  z.array(z.object({ proposal: proposalRow })).parse(rows);

export function parseSnapshotRows(rows: unknown): Snapshot {
  const [row] = z.tuple([snapshotRow]).parse(rows);
  const { proposals, ...rest } = row.snapshot;
  return { ...rest, proposals: proposals.map(({ requestHash: _hash, ...proposal }) => proposal) };
}

const historyRow = z.object({
  history: z.object({
    attempts: z.array(
      z
        .object({
          proposal_id: z.string(),
          attempt: z.number().int().positive(),
          model_id: z.string(),
          outcome: z.enum(ATTEMPT_OUTCOMES),
          response: z.string().nullable(),
        })
        .transform((r) => ({
          proposalId: r.proposal_id,
          attempt: r.attempt,
          modelId: r.model_id,
          outcome: r.outcome,
          response: r.response,
        })),
    ),
    decisions: z.array(decisionRow),
  }),
});

export const parseHistoryRows = (rows: unknown): ProposalHistory | undefined =>
  z.array(historyRow).parse(rows)[0]?.history;

export const parseSeqRows = (rows: unknown) =>
  z.tuple([z.object({ seq: z.number().int().positive() })]).parse(rows)[0].seq;

export const parseVersionRows = (rows: unknown) =>
  z.tuple([z.object({ version: z.number().int().positive() })]).parse(rows)[0].version;

export const parsePolicyRows = (rows: unknown): Policy | undefined => {
  const [row] = z.array(z.object({ policy: z.unknown() })).parse(rows);
  return row && parseStoredPolicy(row.policy);
};

export const parseSenderIdRows = (rows: unknown): string[] =>
  z
    .array(z.object({ sender_id: z.string() }))
    .parse(rows)
    .map((row) => row.sender_id);
