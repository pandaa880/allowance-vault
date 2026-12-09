import { parseCreatePayoutRequest, partnerErrorBodySchema } from './schemas.js';
import type { PartnerHttpStatus, PayoutEventSink, PayoutStore } from './ports.js';
import { createQuoteService, type QuoteRefusal } from './quote-service.js';
import type { PartnerErrorBody, PartnerErrorCode, ReverseError } from '../domain/errors.js';
import {
  DEFAULT_KEY_TTL_MS,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  canonicalJson,
  type CreatePayoutRequest,
  type NewPayoutOutcome,
  type PartnerMode,
  type Payout,
  type ReversalReason,
  type TimeoutFault,
} from '../domain/payout.js';
import type { FxConfig, Quote } from '../domain/quote.js';
import { err, ok, type Result } from '../domain/result.js';
import { buildStatement, toNdjson } from '../domain/statement.js';

export interface PayoutServiceConfig {
  readonly mode: PartnerMode;
  readonly store: PayoutStore;
  readonly newPayoutId: () => string;
  readonly newQuoteId?: () => string;
  readonly fx?: Partial<FxConfig>;
  readonly now?: () => number;
  readonly keyTtlMs?: number;
  readonly enquiryNotFoundDelayMs?: number;
  readonly timeout?: TimeoutFault;
  readonly outcome?: NewPayoutOutcome;
  readonly events?: PayoutEventSink;
  readonly onExecute?: (ctx: {
    readonly reference: string;
    readonly idempotencyKey: string | undefined;
  }) => Promise<void>;
}

export interface SubmitPayoutCommand {
  readonly rawBody: unknown;
  readonly idempotencyKey: string | undefined;
  readonly faultHeader: TimeoutFault | undefined;
}

export type HttpResponseResult =
  | {
      readonly kind: 'json';
      readonly status: PartnerHttpStatus;
      readonly body: unknown;
      readonly headers?: Readonly<Record<string, string>>;
      readonly fault: TimeoutFault;
    }
  | {
      readonly kind: 'json_error';
      readonly status: PartnerHttpStatus;
      readonly body: PartnerErrorBody;
      readonly headers?: Readonly<Record<string, string>>;
    };

export type StatementQuery =
  | { readonly ok: true; readonly body: string }
  | { readonly ok: false; readonly response: HttpResponseResult };

export interface PayoutService {
  createQuote(rawBody: unknown): Promise<HttpResponseResult>;
  setBaseRate(paisePerUsdc: bigint): void;
  reversePayout(id: string, reason: ReversalReason): Promise<Result<Payout, ReverseError>>;
  /** NDJSON statement of money that moved in `[from, to)`; `from`/`to` are raw query strings. */
  statement(from: string | undefined, to: string | undefined): Promise<StatementQuery>;
  submitPayout(cmd: SubmitPayoutCommand): Promise<HttpResponseResult>;
  getPayoutById(id: string): Promise<HttpResponseResult>;
  getPayoutByReference(reference: string): Promise<HttpResponseResult>;
  forgetKey(key: string): Promise<void>;
  forgetReference(reference: string): Promise<void>;
}

function makeErrorBody(code: PartnerErrorCode, message: string): PartnerErrorBody {
  return { error: { code, message } };
}

function quoteRefusalResponse(refusal: QuoteRefusal): HttpResponseResult {
  return { kind: 'json_error', status: refusal.status, body: refusal.body };
}

const STATEMENT_BOUND = /^\d{1,15}$/;

function badStatementQuery(message: string): StatementQuery {
  return {
    ok: false,
    response: { kind: 'json_error', status: 400, body: makeErrorBody('validation_error', message) },
  };
}

export function createPayoutService(config: PayoutServiceConfig): PayoutService {
  const now = config.now ?? Date.now;
  const keyTtlMs = config.keyTtlMs ?? DEFAULT_KEY_TTL_MS;
  const enquiryNotFoundDelayMs = config.enquiryNotFoundDelayMs ?? 0;
  const defaultTimeout = config.timeout ?? 'none';
  const outcome = config.outcome ?? 'paid';
  let quoteCounter = 0;
  const quotes = createQuoteService({
    store: config.store,
    now,
    newQuoteId:
      config.newQuoteId ??
      ((): string => {
        quoteCounter += 1;
        return `qt_mock_${quoteCounter}`;
      }),
    fx: config.fx,
  });

  async function reversePayout(
    id: string,
    reason: ReversalReason,
  ): Promise<Result<Payout, ReverseError>> {
    const payout = await config.store.findPayoutById(id);
    if (!payout) {
      return err({ kind: 'NotFound', message: `payout ${id} not found` });
    }
    if (payout.status === 'reversed') {
      return ok(payout);
    }
    if (payout.status !== 'paid') {
      return err({
        kind: 'InvalidState',
        message: `payout ${id} is ${payout.status}; only a paid payout can be reversed`,
      });
    }
    const reversed: Payout = {
      ...payout,
      status: 'reversed',
      reversedAt: now(),
      reversalReason: reason,
    };
    await config.store.replacePayout(reversed);
    config.events?.publish(reversed);
    return ok(reversed);
  }

  async function statement(
    fromRaw: string | undefined,
    toRaw: string | undefined,
  ): Promise<StatementQuery> {
    if (fromRaw === undefined || toRaw === undefined) {
      return badStatementQuery('from and to are required unix ms integers');
    }
    if (!STATEMENT_BOUND.test(fromRaw) || !STATEMENT_BOUND.test(toRaw)) {
      return badStatementQuery('from and to must be non-negative unix ms integers');
    }
    const from = Number(fromRaw);
    const to = Number(toRaw);
    if (from > to) {
      return badStatementQuery('from must not be after to');
    }
    const payouts = await config.store.listPayouts();
    return { ok: true, body: toNdjson(buildStatement(payouts, from, to)) };
  }

  async function executeNewPayout(
    request: CreatePayoutRequest,
    idempotencyKey: string | undefined,
    registerDedupe: boolean,
    quote: Quote | undefined,
  ): Promise<
    | { readonly status: 201; readonly body: Payout }
    | { readonly status: 500; readonly body: PartnerErrorBody }
  > {
    try {
      if (config.onExecute) {
        await config.onExecute({
          reference: request.reference,
          idempotencyKey,
        });
      }
      const payout: Payout = {
        id: config.newPayoutId(),
        amount: request.amount,
        currency: request.currency,
        reference: request.reference,
        status: outcome,
        metadata: request.metadata,
        createdAt: now(),
        ...(quote
          ? {
              quoteId: quote.id,
              targetAmount: quote.targetAmount,
              targetCurrency: quote.targetCurrency,
            }
          : {}),
      };
      await config.store.savePayout(payout, { registerDedupe });
      // Publish after the payout is durably saved: a debit-then-timeout caller still gets its HTTP
      // silence, but the receiver learns the outcome from the event. `publish` only builds the event
      // and schedules the first attempt; network work runs later, so a slow or failing receiver
      // cannot delay this response or turn a saved debit into a 500.
      config.events?.publish(payout);
      return { status: 201, body: payout };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'internal partner error';
      return { status: 500, body: makeErrorBody('internal_error', message) };
    }
  }

  async function handleStrongSubmit(
    request: CreatePayoutRequest,
    idempotencyKey: string | undefined,
    fault: TimeoutFault,
  ): Promise<HttpResponseResult> {
    if (idempotencyKey === undefined) {
      // Matches Stripe v1: a POST without Idempotency-Key is accepted but gets no replay
      // protection, so a retry creates a second payout.
      const redeemed = await quotes.redeem(request);
      if (!redeemed.ok) {
        return quoteRefusalResponse(redeemed.error);
      }
      const result = await executeNewPayout(request, undefined, false, redeemed.value);
      if (result.status === 500) {
        return { kind: 'json_error', status: 500, body: result.body };
      }
      return { kind: 'json', status: 201, body: result.body, fault };
    }

    const canonicalRequest = canonicalJson(request);
    const startedAt = now();
    const claim = await config.store.claimIdempotencyKey(
      {
        key: idempotencyKey,
        canonicalRequest,
        createdAt: startedAt,
        expiresAt: startedAt + keyTtlMs,
      },
      startedAt,
    );

    if (claim.outcome === 'exists') {
      if (claim.record.canonicalRequest !== canonicalRequest) {
        return {
          kind: 'json_error',
          status: 409,
          body: makeErrorBody(
            'idempotency_conflict',
            'Idempotency-Key was already used with a different request payload',
          ),
        };
      }
      if (claim.record.state === 'in_progress') {
        return {
          kind: 'json_error',
          status: 409,
          headers: { 'Retry-After': '1' },
          body: makeErrorBody(
            'in_progress',
            'A request with this Idempotency-Key is currently in progress',
          ),
        };
      }
      if (claim.record.responseStatus >= 400) {
        const parsedError = partnerErrorBodySchema.safeParse(claim.record.responseBody);
        return {
          kind: 'json_error',
          status: claim.record.responseStatus,
          body: parsedError.success
            ? parsedError.data
            : makeErrorBody('internal_error', 'stored error response is invalid'),
        };
      }
      // A replay performs no new execution, so it must answer normally. The timeout fault only
      // simulates a failure after a fresh execution, never on the replay itself.
      return {
        kind: 'json',
        status: claim.record.responseStatus,
        body: claim.record.responseBody,
        fault: 'none',
      };
    }

    // Stripe rule: a request that fails before execution saves no result under its key, so the
    // caller can retry the same key with a fresh quote.
    const redeemed = await quotes.redeem(request);
    if (!redeemed.ok) {
      await config.store.forgetIdempotencyKey(idempotencyKey);
      return quoteRefusalResponse(redeemed.error);
    }
    const result = await executeNewPayout(request, idempotencyKey, false, redeemed.value);
    await config.store.completeIdempotencyKey(
      idempotencyKey,
      startedAt,
      result.status,
      result.body,
    );
    if (result.status === 500) {
      return { kind: 'json_error', status: 500, body: result.body };
    }
    return { kind: 'json', status: 201, body: result.body, fault };
  }

  async function handleWeakSubmit(
    request: CreatePayoutRequest,
    idempotencyKey: string | undefined,
    fault: TimeoutFault,
  ): Promise<HttpResponseResult> {
    // Intentional check-then-save race across await (ADR 0011): weak-mode reference dedupe can fail
    // under concurrency. Do not add locking here.
    const existing = await config.store.findDedupedPayoutByReference(request.reference);
    if (existing) {
      // A dedupe hit performs no new execution: answer normally, never apply the timeout fault.
      return { kind: 'json', status: 200, body: existing, fault: 'none' };
    }

    const redeemed = await quotes.redeem(request);
    if (!redeemed.ok) {
      return quoteRefusalResponse(redeemed.error);
    }
    const result = await executeNewPayout(request, idempotencyKey, true, redeemed.value);
    if (result.status === 500) {
      return { kind: 'json_error', status: 500, body: result.body };
    }
    return { kind: 'json', status: 201, body: result.body, fault };
  }

  return {
    async createQuote(rawBody) {
      const created = await quotes.create(rawBody);
      return created.status === 201
        ? { kind: 'json', status: 201, body: created.body, fault: 'none' }
        : { kind: 'json_error', status: 400, body: created.body };
    },
    setBaseRate: (paisePerUsdc) => quotes.setBaseRate(paisePerUsdc),
    reversePayout,
    statement,

    async submitPayout(cmd) {
      if (config.mode === 'strong' && cmd.idempotencyKey !== undefined) {
        if (
          cmd.idempotencyKey.length === 0 ||
          cmd.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
        ) {
          return {
            kind: 'json_error',
            status: 400,
            body: makeErrorBody(
              'validation_error',
              `Idempotency-Key must be between 1 and ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
            ),
          };
        }
      }

      const parsed = parseCreatePayoutRequest(cmd.rawBody);
      if (!parsed.ok) {
        return {
          kind: 'json_error',
          status: 400,
          body: makeErrorBody('validation_error', parsed.message),
        };
      }

      const fault = cmd.faultHeader ?? defaultTimeout;
      if (config.mode === 'strong') {
        return handleStrongSubmit(parsed.data, cmd.idempotencyKey, fault);
      }
      return handleWeakSubmit(parsed.data, cmd.idempotencyKey, fault);
    },

    async getPayoutById(id) {
      if (id.length === 0) {
        return {
          kind: 'json_error',
          status: 400,
          body: makeErrorBody('validation_error', 'payout id is required'),
        };
      }
      const payout = await config.store.findPayoutById(id);
      if (!payout) {
        return {
          kind: 'json_error',
          status: 404,
          body: makeErrorBody('not_found', `payout ${id} not found`),
        };
      }
      return { kind: 'json', status: 200, body: payout, fault: 'none' };
    },

    async getPayoutByReference(reference) {
      if (reference.length === 0) {
        return {
          kind: 'json_error',
          status: 400,
          body: makeErrorBody('validation_error', 'reference query parameter is required'),
        };
      }
      const payout = await config.store.findLatestPayoutByReference(reference);
      if (!payout) {
        return {
          kind: 'json_error',
          status: 404,
          body: makeErrorBody('not_found', `payout for reference ${reference} not found`),
        };
      }
      if (config.mode === 'weak' && now() - payout.createdAt < enquiryNotFoundDelayMs) {
        return {
          kind: 'json_error',
          status: 404,
          body: makeErrorBody('not_found', `payout for reference ${reference} not found`),
        };
      }
      return { kind: 'json', status: 200, body: payout, fault: 'none' };
    },

    forgetKey: (key) => config.store.forgetIdempotencyKey(key),
    forgetReference: (reference) => config.store.forgetReferenceDedupe(reference),
  };
}
