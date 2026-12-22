import { PARTNER_PAYOUT_ID_PATTERN } from '@allowance-vault/ledger';
import { REVERSAL_REASONS } from '@allowance-vault/mock-partner';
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
  z.object({
    type: z.literal('reversal'),
    status: z.literal('reversed'),
    reason: z.enum(REVERSAL_REASONS),
    ...fields,
  }),
]);

function parseLine(text: string, number: number): StatementEntry {
  try {
    const parsed = statementLine.parse(JSON.parse(text));
    const { type, payoutId, reference, amount, currency, at } = parsed;
    const entry = { type, payoutId, reference, amount, currency, at };
    return parsed.type === 'reversal' ? { ...entry, reason: parsed.reason } : entry;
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

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;

export interface HttpStatementSourceOptions {
  readonly baseUrl: string;
  readonly fetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  /** For the whole request, body included. */
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

/** The body as text, abandoned once it passes `maxBytes` or the signal aborts. */
async function readCapped(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (response.body === null) return '';
  // Fatal: a replaced byte could turn one reference or id into another without a trace.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal });
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new StatementError(`statement is larger than ${maxBytes} bytes`);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

export function createHttpStatementSource({
  baseUrl,
  fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
}: HttpStatementSourceOptions): StatementSource {
  async function fetchBody(url: string): Promise<string> {
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, { signal });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new StatementError(`statement request failed with status ${response.status}`);
    }
    return readCapped(response, maxBytes, signal);
  }

  return {
    async statement(from, to) {
      const url = new URL('/statements', baseUrl);
      url.search = new URLSearchParams({ from: String(from), to: String(to) }).toString();
      const body = await fetchBody(url.href).catch((cause: unknown) => {
        if (cause instanceof StatementError) throw cause;
        throw new StatementError('statement request failed', { cause });
      });
      return parseStatement(body);
    },
  };
}
