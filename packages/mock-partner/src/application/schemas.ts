import { z } from 'zod';
import { InvalidRequest } from '../domain/errors.js';
import { QUOTE_SOURCE_CURRENCY, QUOTE_TARGET_CURRENCY } from '../domain/quote.js';
import {
  PAYOUT_STATUSES,
  REVERSAL_REASONS,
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
    quoteId: z.string().min(1).optional(),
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
  quoteId: z.string().min(1).optional(),
  targetAmount: z.string().regex(/^\d+$/, 'targetAmount must be an integer string').optional(),
  targetCurrency: payoutCurrencySchema.optional(),
  reversedAt: z.number().int().nonnegative().optional(),
  reversalReason: z.enum(REVERSAL_REASONS).optional(),
});

export const createQuoteRequestSchema = z.strictObject({
  sourceAmount: payoutAmountSchema,
  sourceCurrency: z.literal(QUOTE_SOURCE_CURRENCY),
  targetCurrency: z.literal(QUOTE_TARGET_CURRENCY),
});

export const quoteSchema = z.object({
  id: z.string().min(1),
  sourceAmount: payoutAmountSchema,
  sourceCurrency: payoutCurrencySchema,
  targetAmount: z.string().regex(/^\d+$/, 'targetAmount must be an integer string'),
  targetCurrency: payoutCurrencySchema,
  ratePaisePerUsdc: payoutAmountSchema,
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});

export const reversalRequestSchema = z.strictObject({ reason: z.enum(REVERSAL_REASONS) });

export const WEBHOOK_EVENT_TYPES = ['payout.paid', 'payout.failed', 'payout.reversed'] as const;
export const WEBHOOK_EVENT_STATUSES = ['paid', 'failed', 'reversed'] as const;

const webhookDataBase = {
  payoutId: z.string().min(1),
  reference: payoutReferenceSchema,
  amount: payoutAmountSchema,
  currency: payoutCurrencySchema,
};

const webhookEventBase = {
  id: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
};

// Discriminated on `type`: only a reversal carries `reason`, and a paid or failed event must not.
export const webhookEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...webhookEventBase,
    type: z.literal('payout.paid'),
    data: z.strictObject({ ...webhookDataBase, status: z.literal('paid') }),
  }),
  z.strictObject({
    ...webhookEventBase,
    type: z.literal('payout.failed'),
    data: z.strictObject({ ...webhookDataBase, status: z.literal('failed') }),
  }),
  z.strictObject({
    ...webhookEventBase,
    type: z.literal('payout.reversed'),
    data: z.strictObject({
      ...webhookDataBase,
      status: z.literal('reversed'),
      reason: z.enum(REVERSAL_REASONS),
    }),
  }),
]);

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
  quoteId: z.string().min(1).optional(),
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

type Parsed<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly message: string };

function parseWith<T>(schema: z.ZodType<T>, input: unknown): Parsed<T> {
  const parsed = schema.safeParse(input);
  return parsed.success
    ? { ok: true, data: parsed.data }
    : { ok: false, message: z.prettifyError(parsed.error) };
}

export type CreateQuoteRequest = z.infer<typeof createQuoteRequestSchema>;

export const parseCreateQuoteRequest = (input: unknown): Parsed<CreateQuoteRequest> =>
  parseWith(createQuoteRequestSchema, input);

export const parseReversalRequest = (
  input: unknown,
): Parsed<z.infer<typeof reversalRequestSchema>> => parseWith(reversalRequestSchema, input);

export function parseSubmitPayoutIntent(input: unknown): SubmitPayoutIntent {
  const parsed = submitPayoutIntentSchema.safeParse(input);
  if (!parsed.success) {
    throw new InvalidRequest(`invalid payout intent: ${z.prettifyError(parsed.error)}`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}
