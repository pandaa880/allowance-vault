/** The cases' world as the gate's `Facts` and `Policy`, in memory, with a fixed clock. */
import type { ModelInput } from '../src/application/ports.js';
import { DUPLICATE_WINDOW_MS, RATE_TTL_MS } from '../src/application/settings.js';
import type { ClaimFact, Facts } from '../src/domain/facts.js';
import { parsePolicy, type Policy } from '../src/domain/policy.js';
import { parseRequest, type PayoutRequest } from '../src/domain/request.js';
import { NONE, type EvalCase, type EvalFile } from './cases.js';

export const NOW = 1_800_000_000_000;
const HOUR_MS = 60 * 60_000;
const PERIOD = 'p0';

export type MessageRequest = Extract<PayoutRequest, { kind: 'message' }>;

export interface World {
  readonly facts: Facts;
  readonly policy: Policy;
  /** The case's name for a recipient id the model gave. */
  keyOf(id: string): string;
  idOf(key: string): string;
}

const fixedId = (block: '8000' | '9000', index: number): string =>
  `00000000-0000-4000-${block}-${String(index + 1).padStart(12, '0')}`;

function policyOf({ perPayoutLimit, perRecipientPeriodLimit }: EvalFile['world']): Policy {
  const parsed = parsePolicy({
    perPayoutLimit,
    perRecipientPeriodLimit,
    duplicateWindowMs: DUPLICATE_WINDOW_MS,
    rateTtlMs: RATE_TTL_MS,
    enabledRoutes: ['PARTNER'],
    rate: { paisePerUsdc: '8450', setAt: NOW - HOUR_MS },
  });
  if (!parsed.ok) throw new Error('the cases give a policy the product refuses');
  return parsed.value;
}

export function buildWorld(world: EvalFile['world']): World {
  const ids = new Map(world.members.map((m, i) => [m.key, fixedId('8000', i)]));
  const keys = new Map([...ids].map(([key, id]) => [id, key]));
  const idOf = (key: string): string => ids.get(key) ?? NONE;
  const claims = world.payments.map((payment, i): ClaimFact => ({
    claimId: fixedId('9000', i),
    recipientId: idOf(payment.member),
    route: 'PARTNER',
    amount: payment.amount,
    period: PERIOD,
    status: 'settled',
    hasReserve: true,
    reversed: false,
    permittedAt: NOW - payment.hoursAgo * HOUR_MS,
  }));
  const members = world.members.map(({ key, firstName, aliases, removed }) => ({
    id: idOf(key),
    firstName,
    aliases,
    removed,
  }));
  return {
    facts: { members, period: PERIOD, unusedCap: world.unusedCap, claims },
    policy: policyOf(world),
    idOf,
    keyOf: (id) => (id === NONE ? NONE : (keys.get(id) ?? 'unknown')),
  };
}

export function requestOf({ message, amount }: EvalCase): MessageRequest {
  const parsed = parseRequest({
    kind: 'message',
    message,
    amount: amount.toString(),
    route: 'PARTNER',
  });
  if (!parsed.ok || parsed.value.kind !== 'message') {
    throw new Error('a case holds a request the product refuses');
  }
  return parsed.value;
}

/** As the service builds it: active members only. */
export const modelInputOf = (
  { message, amount }: MessageRequest,
  { facts }: World,
): ModelInput => ({
  message,
  amount: amount.toString(),
  members: facts.members
    .filter((m) => !m.removed)
    .map(({ id, firstName, aliases }) => ({ id, firstName, aliases })),
});
