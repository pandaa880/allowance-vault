import { z } from 'zod';
import { quoteSchema, type MockPartnerHandle } from '../../src/index.js';

type App = MockPartnerHandle['app'];

const idSchema = z.object({ id: z.string() });
export const looseRecordSchema = z.record(z.string(), z.unknown());

/** Reads a JSON body through a schema, so tests never assert on `any`. */
export async function readAs<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
  return schema.parse(await res.json());
}

export function payoutBody(
  reference: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    amount: '10000000',
    currency: 'USDC',
    reference,
    metadata: { claimId: reference },
    ...overrides,
  };
}

export async function postPayout(
  app: App,
  body: Record<string, unknown>,
  idempotencyKey?: string,
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (idempotencyKey !== undefined) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  return app.request('/payouts', { method: 'POST', headers, body: JSON.stringify(body) });
}

export async function postQuote(
  app: App,
  overrides: Record<string, unknown> = {},
): Promise<Response> {
  return app.request('/quotes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sourceAmount: '10000000',
      sourceCurrency: 'USDC',
      targetCurrency: 'INR',
      ...overrides,
    }),
  });
}

export async function createQuoteId(
  app: App,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  return (await readAs(await postQuote(app, overrides), quoteSchema)).id;
}

/** Creates a payout and returns its id. */
export async function createPayoutId(
  app: App,
  reference: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await postPayout(app, payoutBody(reference, overrides), `key-${reference}`);
  return (await readAs(res, idSchema)).id;
}

export async function postReverse(app: App, id: string, body: unknown): Promise<Response> {
  return app.request(`/_admin/payouts/${id}/reverse`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
