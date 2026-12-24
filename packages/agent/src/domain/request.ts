import { err, ok, type Result } from '@allowance-vault/ledger';
import { z } from 'zod';
import { parseAmount } from './amount.js';
import { ROUTES } from './route.js';

const MAX_MESSAGE_CODE_POINTS = 500;

export const REQUEST_KINDS = ['message', 'repeat'] as const;

const amount = z.string().transform((input, context) => {
  const parsed = parseAmount(input);
  if (parsed.ok) return parsed.value;
  context.addIssue({ code: 'custom', message: parsed.error.kind });
  return z.NEVER;
});

export const messageText = z
  .string()
  .refine((text) => text.trim() !== '', 'blank message')
  // Postgres cannot store it, so the request is refused here and not at the insert.
  .refine((text) => !text.includes('\0'), 'message holds U+0000')
  // With the `u` flag this matches only half of a surrogate pair on its own.
  .refine((text) => !/\p{Surrogate}/u.test(text), 'message holds a lone surrogate')
  .refine((text) => Array.from(text).length <= MAX_MESSAGE_CODE_POINTS, 'message too long');

/** A repeat carries no message, recipient or route: those are copied from our own record. */
const payoutRequest = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('message'),
    message: messageText,
    amount,
    route: z.enum(ROUTES),
  }),
  z.strictObject({ kind: z.literal('repeat'), paymentId: z.guid().toLowerCase(), amount }),
]);

export type PayoutRequest = z.infer<typeof payoutRequest>;
export type RequestRejection = { readonly kind: 'InvalidRequest' };

export function parseRequest(input: unknown): Result<PayoutRequest, RequestRejection> {
  const parsed = payoutRequest.safeParse(input);
  return parsed.success ? ok(parsed.data) : err({ kind: 'InvalidRequest' });
}
