import { ok } from '@allowance-vault/ledger';
import type { ClaimFact, Facts, Member } from '../../src/domain/facts.js';
import { decide, type Decision } from '../../src/domain/gate.js';
import type { ModelAnswer, ModelResult } from '../../src/domain/model-answer.js';
import type { Policy } from '../../src/domain/policy.js';
import type { PayoutRequest } from '../../src/domain/request.js';

export const DAY = 86_400_000;
export const NOW = 1_800_000_000_000;
export const PERIOD = '2027-01';
export const EARLIER_ID = '00000000-0000-4000-8000-000000000001';

export const member = (id: string, firstName: string, extra: Partial<Member> = {}): Member => ({
  id,
  firstName,
  aliases: [],
  removed: false,
  ...extra,
});

export const AARAV = member('aarav', 'Aarav', { aliases: ['Aaru'] });
export const PRIYA = member('priya', 'Priya');

export const claim = (extra: Partial<ClaimFact> = {}): ClaimFact => ({
  claimId: EARLIER_ID,
  recipientId: AARAV.id,
  route: 'PARTNER',
  amount: 7n,
  period: '2026-12',
  status: 'settled',
  hasReserve: true,
  reversed: false,
  permittedAt: NOW - 10 * DAY,
  ...extra,
});

/** A second claim, this period, permitted a while ago. */
export const current = (extra: Partial<ClaimFact> = {}): ClaimFact =>
  claim({
    claimId: '00000000-0000-4000-8000-000000000002',
    period: PERIOD,
    permittedAt: NOW - 2 * DAY,
    ...extra,
  });

export const facts = (extra: Partial<Facts> = {}): Facts => ({
  members: [AARAV, PRIYA],
  period: PERIOD,
  unusedCap: 1_000_000n,
  claims: [claim()],
  ...extra,
});

export const policy = (extra: Partial<Policy> = {}): Policy => ({
  perPayoutLimit: 1000n,
  perRecipientPeriodLimit: 2000n,
  duplicateWindowMs: DAY,
  rateTtlMs: 30 * DAY,
  enabledRoutes: ['PARTNER'],
  rate: { paisePerUsdc: '8450', setAt: NOW - DAY },
  ...extra,
});

export const request = (
  extra: Partial<Extract<PayoutRequest, { kind: 'message' }>> = {},
): PayoutRequest => ({
  kind: 'message',
  message: 'send Aarav money',
  amount: 100n,
  route: 'PARTNER',
  ...extra,
});

export const repeat = (amount = 100n, paymentId = EARLIER_ID): PayoutRequest => ({
  kind: 'repeat',
  paymentId,
  amount,
});

export const answer = (extra: Partial<ModelAnswer> = {}): ModelResult =>
  ok({
    intent: 'payout_request',
    recipient: AARAV.id,
    risk: 'none',
    confidence: 'high',
    ...extra,
  });

export interface Scenario {
  readonly request?: PayoutRequest;
  readonly model?: ModelResult | null;
  readonly facts?: Partial<Facts>;
  readonly policy?: Partial<Policy>;
}

export const run = (scenario: Scenario = {}): Decision =>
  decide(
    scenario.request ?? request(),
    scenario.model === undefined ? answer() : scenario.model,
    facts(scenario.facts),
    policy(scenario.policy),
    NOW,
  );

export const outcome = ({ verdict, reasons }: Decision) => ({ verdict, reasons });
