import { PARTNER_PAYOUT_ID_PATTERN } from '@allowance-vault/ledger';
import { z } from 'zod';
import type { StatementSource } from '../application/run-reconciliation.js';
import type { StatementEntry } from '../domain/report.js';

/** The statement could not be read whole, so there is no report. */
export class StatementError extends Error {
  override readonly name = 'StatementError';
}

const fields = {
  payoutId: z.string().regex(PARTNER_PAYOUT_ID_PATTERN),
  reference: z.string().min(1).max(255),
  amount: z
    .string()
    .regex(/^[1-9]\d{0,18}$/)
    .transform((text) => BigInt(text)),
  currency: z.string().min(1).max(16),
  at: z.number().int().nonnegative(),
};

const statementLine = z.discriminatedUnion('type', [
  z.object({ type: z.literal('payout'), status: z.literal('paid'), ...fields }),
  z.object({ type: z.literal('reversal'), status: z.literal('reversed'), ...fields }),
]);

function parseLine(text: string, number: number): StatementEntry {
  try {
    const { type, payoutId, reference, amount, currency, at } = statementLine.parse(
      JSON.parse(text),
    );
    return { type, payoutId, reference, amount, currency, at };
  } catch (cause) {
    throw new StatementError(`statement line ${number} is malformed`, { cause });
  }
}

/** NDJSON: every line ends in a newline, so a body that does not was cut off. */
export function parseStatement(body: string): readonly StatementEntry[] {
  if (body === '') return [];
  if (!body.endsWith('\n')) throw new StatementError('statement is cut off: no final newline');
  return body
    .slice(0, -1)
    .split('\n')
    .map((text, index) => parseLine(text, index + 1));
}

export interface HttpStatementSourceOptions {
  readonly baseUrl: string;
  readonly fetch: (url: string) => Promise<Response>;
}

export function createHttpStatementSource({
  baseUrl,
  fetch,
}: HttpStatementSourceOptions): StatementSource {
  return {
    async statement(from, to) {
      const url = new URL('/statements', baseUrl);
      url.search = new URLSearchParams({ from: String(from), to: String(to) }).toString();
      const response = await fetch(url.href);
      if (!response.ok) {
        throw new StatementError(`statement request failed with status ${response.status}`);
      }
      return parseStatement(await response.text());
    },
  };
}
