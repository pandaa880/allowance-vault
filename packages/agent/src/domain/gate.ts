import type { Facts } from './facts.js';
import type { ModelResult } from './model-answer.js';
import { checkName } from './name-check.js';
import { policyHash } from './policy-hash.js';
import type { Policy } from './policy.js';
import { verdictOf, type Reason, type Verdict } from './reasons.js';
import type { PayoutRequest } from './request.js';
import type { Route } from './route.js';
import { recipientReasons, termReasons, type Terms } from './rules.js';
import { activeMember, repeatSubject, type Subject } from './subject.js';

/** A verdict with what it was about, which is what a parent approves. */
export interface Decision {
  readonly verdict: Verdict;
  /** Every reason, sorted. */
  readonly reasons: readonly Reason[];
  /** Always the request's own amount. */
  readonly amount: bigint;
  readonly route: Route | null;
  readonly recipient: { readonly id: string; readonly name: string } | null;
  readonly period: string;
  readonly policyHash: string;
}

type MessageRequest = Extract<PayoutRequest, { kind: 'message' }>;

/** A message request's recipient and reasons come from the model's answer. */
function messageSubject(request: MessageRequest, model: ModelResult | null, facts: Facts): Subject {
  const { route } = request;
  if (!model?.ok) return { route, recipient: null, reasons: ['model_failure'] };
  const { intent, risk, confidence } = model.value;
  const recipient = activeMember(facts, model.value.recipient);
  const reasons: Reason[] = [];
  if (intent !== 'payout_request') reasons.push('not_a_payout_request');
  if (!recipient) reasons.push('unknown_recipient');
  if (risk !== 'none') reasons.push('model_risk');
  if (confidence !== 'high') reasons.push('low_confidence');
  if (recipient && !checkName(request.message, facts.members, recipient.id)) {
    reasons.push('name_check_failed');
  }
  return { route, recipient, reasons };
}

function decision(subject: Subject, reasons: readonly Reason[], terms: Terms): Decision {
  const { route, recipient } = subject;
  return {
    verdict: verdictOf(reasons),
    reasons: [...new Set(reasons)].toSorted(),
    amount: terms.amount,
    route,
    recipient: recipient && { id: recipient.id, name: recipient.firstName },
    period: terms.facts.period,
    policyHash: policyHash(terms.policy),
  };
}

/** The denials known before any model call, or null when there are none. */
export function earlyDeny(
  request: PayoutRequest,
  facts: Facts,
  policy: Policy,
  now: number,
): Decision | null {
  const terms = { amount: request.amount, facts, policy, now };
  const subject: Subject =
    request.kind === 'repeat'
      ? repeatSubject(request, facts)
      : { route: request.route, recipient: null, reasons: [] };
  const reasons = [...subject.reasons, ...termReasons(subject.route, terms)];
  return reasons.length > 0 ? decision(subject, reasons, terms) : null;
}

/** The gate. A repeat ignores `model`; a message without a model answer is a failure. */
export function decide(
  request: PayoutRequest,
  model: ModelResult | null,
  facts: Facts,
  policy: Policy,
  now: number,
): Decision {
  const terms = { amount: request.amount, facts, policy, now };
  const subject =
    request.kind === 'repeat'
      ? repeatSubject(request, facts)
      : messageSubject(request, model, facts);
  const reasons = [...subject.reasons, ...termReasons(subject.route, terms)];
  if (request.amount > policy.perPayoutLimit) reasons.push('over_payout_limit');
  if (subject.recipient) reasons.push(...recipientReasons(subject.recipient.id, terms));
  return decision(subject, reasons, terms);
}
