import { err, ok, type Result } from '@allowance-vault/ledger';
import { z } from 'zod';

export const INTENTS = ['payout_request', 'change_limit', 'question', 'other'] as const;
export const RISKS = ['none', 'duplicate', 'unusual_amount', 'unusual_recipient', 'other'] as const;
export const CONFIDENCES = ['low', 'medium', 'high'] as const;

/** Closed questions only. Strict: an answer with an amount or any other field is invalid. */
const modelAnswer = z.strictObject({
  intent: z.enum(INTENTS),
  /** A member id, or `none`. The gate checks it against our own member list. */
  recipient: z.string().min(1),
  risk: z.enum(RISKS),
  confidence: z.enum(CONFIDENCES),
});

export type ModelAnswer = z.infer<typeof modelAnswer>;
export type ModelFailure = { readonly kind: 'ModelFailure' };
export type ModelResult = Result<ModelAnswer, ModelFailure>;

export function parseModelAnswer(input: unknown): ModelResult {
  const parsed = modelAnswer.safeParse(input);
  return parsed.success ? ok(parsed.data) : err({ kind: 'ModelFailure' });
}
