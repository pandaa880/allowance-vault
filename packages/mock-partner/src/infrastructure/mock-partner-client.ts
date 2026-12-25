import { z } from 'zod';
import type { PartnerPort } from '../application/ports.js';
import {
  parseCreateQuoteRequest,
  parseSubmitPayoutIntent,
  partnerErrorBodySchema,
  payoutSchema,
  quoteSchema,
  type CreateQuoteRequest,
} from '../application/schemas.js';
import {
  InvalidRequest,
  type EnquireError,
  type PartnerErrorBody,
  type QuoteError,
  type SubmitError,
} from '../domain/errors.js';
import type { Quote } from '../domain/quote.js';
import {
  DEFAULT_KEY_TTL_MS,
  type PartnerCapabilities,
  type Payout,
  type SubmitPayoutIntent,
  type SubmitPayoutResult,
} from '../domain/payout.js';
import { err, ok, type Result } from '../domain/result.js';

export type FetchLike = typeof globalThis.fetch;

export interface MockPartnerClientOptions {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly fetch?: FetchLike;
  readonly capabilities?: Partial<PartnerCapabilities>;
}

const DEFAULT_CAPABILITIES: PartnerCapabilities = {
  idempotencyKey: true,
  keyTtlMs: DEFAULT_KEY_TTL_MS,
  enquiryConsistency: 'strong',
  eventSource: 'polling',
  recipientOnboarding: false,
  steps: 1,
};

function normalizeBaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.toString().replace(/\/+$/, '');
  } catch (error) {
    throw new InvalidRequest(`invalid baseUrl: ${rawUrl}`, { cause: error });
  }
}

const MAX_CAUSE_DEPTH = 5;

type RequestFailure =
  | { readonly kind: 'Timeout'; readonly message: string }
  | { readonly kind: 'TransportError'; readonly message: string }
  | { readonly kind: 'MalformedResponse'; readonly status: number; readonly message: string };

function isTimeoutError(error: unknown, depth = 0): boolean {
  if (depth >= MAX_CAUSE_DEPTH || typeof error !== 'object' || error === null) {
    return false;
  }
  const candidate = error as { readonly name?: unknown; readonly cause?: unknown };
  if (candidate.name === 'TimeoutError' || candidate.name === 'AbortError') {
    return true;
  }
  return isTimeoutError(candidate.cause, depth + 1);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseRetryAfter(headerValue: string | null): number | null {
  if (headerValue === null) {
    return null;
  }
  if (!/^\d+$/.test(headerValue.trim())) {
    return null;
  }
  const seconds = Number(headerValue.trim());
  return Number.isSafeInteger(seconds) ? seconds : null;
}

export class MockPartnerClient implements PartnerPort {
  readonly capabilities: PartnerCapabilities;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #fetch: FetchLike;

  constructor(options: MockPartnerClientOptions) {
    this.#baseUrl = normalizeBaseUrl(options.baseUrl);
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new InvalidRequest('timeoutMs must be a positive finite number');
    }
    this.#timeoutMs = options.timeoutMs;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.capabilities = { ...DEFAULT_CAPABILITIES, ...options.capabilities };
  }

  async submit(intent: SubmitPayoutIntent): Promise<Result<SubmitPayoutResult, SubmitError>> {
    const parsedIntent = parseSubmitPayoutIntent(intent);
    const body = JSON.stringify({
      amount: parsedIntent.amount,
      currency: parsedIntent.currency,
      reference: parsedIntent.reference,
      metadata: {
        ...parsedIntent.metadata,
        // The reference always wins: a caller's metadata.claimId must not override it.
        claimId: parsedIntent.reference,
      },
      ...(parsedIntent.quoteId !== undefined ? { quoteId: parsedIntent.quoteId } : {}),
      ...(parsedIntent.payee !== undefined ? { payee: parsedIntent.payee } : {}),
    });

    const res = await this.#requestAndParse(
      `${this.#baseUrl}/payouts`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': parsedIntent.idempotencyKey,
        },
        body,
      },
      payoutSchema,
      (status, headers, errorBody): SubmitError => {
        const { code, message } = errorBody.error;
        if (status === 409 && code === 'idempotency_conflict') {
          return { kind: 'IdempotencyConflict', message };
        }
        if (status === 409 && code === 'in_progress') {
          return {
            kind: 'InProgress',
            retryAfterSeconds: parseRetryAfter(headers.get('Retry-After')),
            message,
          };
        }
        if (status === 400) {
          return { kind: 'ValidationError', message };
        }
        if (status === 422 && code === 'quote_expired') {
          return { kind: 'QuoteExpired', message };
        }
        return { kind: 'UnexpectedStatus', status, code, message };
      },
    );
    if (!res.ok) {
      return res;
    }
    const { reference, id, status, quoteId, targetAmount, targetCurrency } = res.value;
    return ok({
      reference,
      payoutId: id,
      status,
      ...(quoteId !== undefined ? { quoteId, targetAmount, targetCurrency } : {}),
    });
  }

  /** Asks the partner for a USDC to INR quote; amounts are base-unit integer strings. */
  async quote(request: CreateQuoteRequest): Promise<Result<Quote, QuoteError>> {
    const parsed = parseCreateQuoteRequest(request);
    if (!parsed.ok) {
      throw new InvalidRequest(`invalid quote request: ${parsed.message}`);
    }
    return this.#requestAndParse(
      `${this.#baseUrl}/quotes`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(parsed.data),
      },
      quoteSchema,
      (status, _headers, errorBody): QuoteError => {
        const { code, message } = errorBody.error;
        if (status === 400) {
          return { kind: 'ValidationError', message };
        }
        return { kind: 'UnexpectedStatus', status, code, message };
      },
    );
  }

  async enquire(reference: string): Promise<Result<Payout, EnquireError>> {
    if (typeof reference !== 'string' || reference.length === 0) {
      throw new InvalidRequest('reference must be a non-empty string');
    }

    return this.#requestAndParse(
      `${this.#baseUrl}/payouts?reference=${encodeURIComponent(reference)}`,
      { method: 'GET' },
      payoutSchema,
      (status, _headers, errorBody): EnquireError => {
        const { code, message } = errorBody.error;
        if (status === 404 && code === 'not_found') {
          return { kind: 'NotFound', reference, message };
        }
        return { kind: 'UnexpectedStatus', status, code, message };
      },
    );
  }

  async #requestAndParse<TSuccess, TError>(
    url: string,
    init: Omit<RequestInit, 'signal'>,
    successSchema: z.ZodType<TSuccess>,
    mapHttpError: (status: number, headers: Headers, body: PartnerErrorBody) => TError,
  ): Promise<Result<TSuccess, RequestFailure | TError>> {
    let response: Response;
    try {
      response = await this.#fetch(url, {
        ...init,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      if (isTimeoutError(error)) {
        return err({ kind: 'Timeout', message: errorMessage(error) });
      }
      return err({ kind: 'TransportError', message: errorMessage(error) });
    }

    const json = await this.#readJson(response);
    if (!json.ok) {
      return json;
    }

    if (response.ok) {
      const parsedSuccess = successSchema.safeParse(json.value);
      if (!parsedSuccess.success) {
        return err({
          kind: 'MalformedResponse',
          status: response.status,
          message: z.prettifyError(parsedSuccess.error),
        });
      }
      return ok(parsedSuccess.data);
    }

    const parsedError = partnerErrorBodySchema.safeParse(json.value);
    if (!parsedError.success) {
      return err({
        kind: 'MalformedResponse',
        status: response.status,
        message: z.prettifyError(parsedError.error),
      });
    }

    return err(mapHttpError(response.status, response.headers, parsedError.data));
  }

  async #readJson(response: Response): Promise<Result<unknown, RequestFailure>> {
    try {
      return ok(await response.json());
    } catch (error) {
      if (isTimeoutError(error)) {
        return err({ kind: 'Timeout', message: errorMessage(error) });
      }
      if (error instanceof SyntaxError) {
        return err({
          kind: 'MalformedResponse',
          status: response.status,
          message: `invalid JSON response: ${errorMessage(error)}`,
        });
      }
      return err({ kind: 'TransportError', message: errorMessage(error) });
    }
  }
}
