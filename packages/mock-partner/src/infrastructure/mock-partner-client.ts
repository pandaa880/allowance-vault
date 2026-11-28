import { z } from 'zod';
import type { PartnerPort } from '../application/ports.js';
import {
  parseSubmitPayoutIntent,
  partnerErrorBodySchema,
  payoutSchema,
} from '../application/schemas.js';
import { InvalidRequest, type EnquireError, type SubmitError } from '../domain/errors.js';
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

function isTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const candidate = error as { readonly name?: unknown; readonly cause?: unknown };
  if (candidate.name === 'TimeoutError' || candidate.name === 'AbortError') {
    return true;
  }
  return isTimeoutError(candidate.cause);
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
        claimId: parsedIntent.reference,
        ...parsedIntent.metadata,
      },
    });

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/payouts`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': parsedIntent.idempotencyKey,
        },
        body,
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
      const parsedPayout = payoutSchema.safeParse(json.value);
      if (!parsedPayout.success) {
        return err({
          kind: 'MalformedResponse',
          status: response.status,
          message: z.prettifyError(parsedPayout.error),
        });
      }
      return ok({
        reference: parsedPayout.data.reference,
        payoutId: parsedPayout.data.id,
        status: parsedPayout.data.status,
      });
    }

    const parsedError = partnerErrorBodySchema.safeParse(json.value);
    if (!parsedError.success) {
      return err({
        kind: 'MalformedResponse',
        status: response.status,
        message: z.prettifyError(parsedError.error),
      });
    }

    const { code, message } = parsedError.data.error;
    if (response.status === 409 && code === 'idempotency_conflict') {
      return err({ kind: 'IdempotencyConflict', message });
    }
    if (response.status === 409 && code === 'in_progress') {
      return err({
        kind: 'InProgress',
        retryAfterSeconds: parseRetryAfter(response.headers.get('Retry-After')),
        message,
      });
    }
    if (response.status === 400) {
      return err({ kind: 'ValidationError', message });
    }
    return err({
      kind: 'UnexpectedStatus',
      status: response.status,
      code,
      message,
    });
  }

  async enquire(reference: string): Promise<Result<Payout, EnquireError>> {
    if (typeof reference !== 'string' || reference.length === 0) {
      throw new InvalidRequest('reference must be a non-empty string');
    }

    let response: Response;
    try {
      response = await this.#fetch(
        `${this.#baseUrl}/payouts?reference=${encodeURIComponent(reference)}`,
        {
          method: 'GET',
          signal: AbortSignal.timeout(this.#timeoutMs),
        },
      );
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
      const parsedPayout = payoutSchema.safeParse(json.value);
      if (!parsedPayout.success) {
        return err({
          kind: 'MalformedResponse',
          status: response.status,
          message: z.prettifyError(parsedPayout.error),
        });
      }
      return ok(parsedPayout.data);
    }

    const parsedError = partnerErrorBodySchema.safeParse(json.value);
    if (!parsedError.success) {
      return err({
        kind: 'MalformedResponse',
        status: response.status,
        message: z.prettifyError(parsedError.error),
      });
    }

    const { code, message } = parsedError.data.error;
    if (response.status === 404 && code === 'not_found') {
      return err({ kind: 'NotFound', reference, message });
    }
    return err({
      kind: 'UnexpectedStatus',
      status: response.status,
      code,
      message,
    });
  }

  async #readJson(
    response: Response,
  ): Promise<
    Result<
      unknown,
      { readonly kind: 'MalformedResponse'; readonly status: number; readonly message: string }
    >
  > {
    try {
      return ok(await response.json());
    } catch (error) {
      return err({
        kind: 'MalformedResponse',
        status: response.status,
        message: `invalid JSON response: ${errorMessage(error)}`,
      });
    }
  }
}
