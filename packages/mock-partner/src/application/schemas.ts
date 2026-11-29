import { z } from 'zod';
import { InvalidRequest } from '../domain/errors.js';
import {
  PAYOUT_STATUSES,
  type CreatePayoutRequest,
  type SubmitPayoutIntent,
} from '../domain/payout.js';

const POSITIVE_INT_STRING = /^[1-9]\d*$/;
const CURRENCY_PATTERN = /^[A-Za-z]{3,10}$/;

const payoutAmountSchema = z
  .string()
  .regex(POSITIVE_INT_STRING, 'amount must be a positive integer string in base units');
const payoutCurrencySchema = z
  .string()
  .regex(CURRENCY_PATTERN, 'currency must be a 3-10 letter code');
const payoutReferenceSchema = z.string().min(1);

export const payoutMetadataSchema = z.looseObject({
  claimId: z.string().min(1),
});

export const createPayoutRequestSchema = z
  .strictObject({
    amount: payoutAmountSchema,
    currency: payoutCurrencySchema,
    reference: payoutReferenceSchema,
    metadata: payoutMetadataSchema,
  })
  // The reference is authoritative: metadata.claimId must agree with it, never override it.
  .refine((request) => request.metadata.claimId === request.reference, {
    message: 'metadata.claimId must equal reference',
    path: ['metadata', 'claimId'],
  });

export const payoutSchema = z.object({
  id: z.string().min(1),
  amount: payoutAmountSchema,
  currency: payoutCurrencySchema,
  reference: payoutReferenceSchema,
  status: z.enum(PAYOUT_STATUSES),
  metadata: payoutMetadataSchema,
  createdAt: z.number().int().nonnegative(),
});

export const WEBHOOK_EVENT_TYPES = ['payout.paid', 'payout.failed'] as const;
export const WEBHOOK_EVENT_STATUSES = ['paid', 'failed'] as const;

export const webhookEventSchema = z.strictObject({
  id: z.string().min(1),
  type: z.enum(WEBHOOK_EVENT_TYPES),
  createdAt: z.number().int().nonnegative(),
  data: z.strictObject({
    payoutId: z.string().min(1),
    reference: payoutReferenceSchema,
    status: z.enum(WEBHOOK_EVENT_STATUSES),
    amount: payoutAmountSchema,
    currency: payoutCurrencySchema,
  }),
});

export type WebhookEvent = z.infer<typeof webhookEventSchema>;

export const partnerErrorBodySchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string(),
  }),
});

export const submitPayoutIntentSchema = z.object({
  idempotencyKey: z.string().min(1),
  amount: payoutAmountSchema,
  currency: payoutCurrencySchema,
  reference: payoutReferenceSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export function parseCreatePayoutRequest(
  input: unknown,
):
  | { readonly ok: true; readonly data: CreatePayoutRequest }
  | { readonly ok: false; readonly message: string } {
  const parsed = createPayoutRequestSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, message: z.prettifyError(parsed.error) };
  }
  return { ok: true, data: parsed.data };
}

export function parseSubmitPayoutIntent(input: unknown): SubmitPayoutIntent {
  const parsed = submitPayoutIntentSchema.safeParse(input);
  if (!parsed.success) {
    throw new InvalidRequest(`invalid payout intent: ${z.prettifyError(parsed.error)}`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}
