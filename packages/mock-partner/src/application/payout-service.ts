import type { ClaimGate } from './claim-gate.js';
import { createClaimIntake, hashRequest, type ClaimAccepted } from './claim-intake.js';
import { parseCreatePayoutRequest, partnerErrorBodySchema } from './schemas.js';
import type { PartnerHttpStatus, PayoutEventSink, PayoutStore } from './ports.js';
import {
  createQuoteService,
  quoteExpiredRefusal,
  quoteUsedRefusal,
  type QuoteRefusal,
} from './quote-service.js';
import {
  InvalidRequest,
  type PartnerErrorBody,
  type PartnerErrorCode,
  type ReverseError,
} from '../domain/errors.js';
import {
  DEFAULT_KEY_TTL_MS,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  REVERSAL_REASONS,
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
  /** Set in chain mode: a payout then starts `pending`, for a claim the gate accepts. */
  readonly claims?: ClaimGate;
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

type ExecutedOutcome = ClaimAccepted | { readonly status: 500; readonly body: PartnerErrorBody };

type ExecuteOutcome =
  | ExecutedOutcome
  | { readonly status: 'refused'; readonly refusal: QuoteRefusal };

function executedResponse(result: ExecutedOutcome, fault: TimeoutFault): HttpResponseResult {
  return result.status === 500
    ? { kind: 'json_error', status: 500, body: result.body }
    : // The timeout fault belongs to a new payout; 200 is the one the claim already has.
      {
        kind: 'json',
        status: result.status,
        body: result.body,
        fault: result.status === 200 ? 'none' : fault,
      };
}

function quoteRefusalResponse(refusal: QuoteRefusal): HttpResponseResult {
  return { kind: 'json_error', status: refusal.status, body: refusal.body };
}

const STATEMENT_BOUND = /^(0|[1-9]\d*)$/;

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
  const quotes = createQuoteService({
    store: config.store,
    now,
    // Random, not a counter: a restarted partner must not reissue an id the ledger already holds.
    newQuoteId: config.newQuoteId ?? ((): string => `qt_mock_${crypto.randomUUID()}`),
    fx: config.fx,
  });

  const intake =
    config.claims &&
    createClaimIntake({
      store: config.store,
      gate: config.claims,
      quotes,
      newPayoutId: config.newPayoutId,
      now,
      events: config.events,
      onExecute: config.onExecute,
    });

  /** Chain mode needs a payee and a quote; the payee comes only with it. */
  function chainFieldError(request: CreatePayoutRequest): string | undefined {
    if (intake) {
      if (!request.payee) return 'payee is required';
      return request.quoteId === undefined ? 'quoteId is required in chain mode' : undefined;
    }
    return request.payee ? 'payee is only accepted in chain mode' : undefined;
  }

  async function reversePayout(
    id: string,
    reason: ReversalReason,
  ): Promise<Result<Payout, ReverseError>> {
    if (!REVERSAL_REASONS.includes(reason)) {
      throw new InvalidRequest(`reason must be one of: ${REVERSAL_REASONS.join(', ')}`);
    }
    // The store does the check and the write atomically; only the caller that wins publishes.
    const result = await config.store.reversePayout(id, reason, now());
    if (result.kind === 'not_found') {
      return err({ kind: 'NotFound', message: `payout ${id} not found` });
    }
    if (result.kind === 'invalid_state') {
      return err({
        kind: 'InvalidState',
        message: `payout ${id} is ${result.status}; only a paid payout can be reversed`,
      });
    }
    if (result.kind === 'reversed') {
      config.events?.publish(result.payout);
    }
    return ok(result.payout);
  }

  async function statement(
    fromRaw: string | undefined,
    toRaw: string | undefined,
  ): Promise<StatementQuery> {
    if (fromRaw === undefined || toRaw === undefined) {
      return badStatementQuery('from and to are required unix ms integers');
    }
    const from = Number(fromRaw);
    const to = Number(toRaw);
    if (
      !STATEMENT_BOUND.test(fromRaw) ||
      !STATEMENT_BOUND.test(toRaw) ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to)
    ) {
      return badStatementQuery('from and to must be non-negative unix ms integers');
    }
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
  ): Promise<ExecuteOutcome> {
    try {
      if (config.onExecute) {
        await config.onExecute({
          reference: request.reference,
          idempotencyKey,
        });
      }
      // The payout starts now: this instant is both its `createdAt` and the quote's expiry test.
      const startedAt = now();
      const payout: Payout = {
        id: config.newPayoutId(),
        amount: request.amount,
        currency: request.currency,
        reference: request.reference,
        status: outcome,
        metadata: request.metadata,
        createdAt: startedAt,
        ...(quote
          ? {
              quoteId: quote.id,
              targetAmount: quote.targetAmount,
              targetCurrency: quote.targetCurrency,
            }
          : {}),
      };
      // One quote, one payout, never after expiry: the store checks both and consumes the quote in
      // the same step that saves. Anything that failed earlier leaves the quote unconsumed.
      const saved = await config.store.savePayout(payout, {
        registerDedupe,
        ...(quote ? { quote: { id: quote.id, nowMs: startedAt } } : {}),
      });
      if (quote && saved !== 'saved') {
        const refusalFor = saved === 'quote_expired' ? quoteExpiredRefusal : quoteUsedRefusal;
        return { status: 'refused', refusal: refusalFor(quote.id) };
      }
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

  /** Checks the quote, then executes. An `err` is a quote refusal: nothing was debited. */
  async function redeemAndExecute(
    request: CreatePayoutRequest,
    idempotencyKey: string | undefined,
    registerDedupe: boolean,
  ): Promise<Result<ExecutedOutcome, QuoteRefusal>> {
    if (intake && request.payee) {
      return intake.submit({ ...request, payee: request.payee }, idempotencyKey);
    }
    const redeemed = await quotes.redeem(request);
    if (!redeemed.ok) {
      return redeemed;
    }
    const result = await executeNewPayout(request, idempotencyKey, registerDedupe, redeemed.value);
    return result.status === 'refused' ? err(result.refusal) : ok(result);
  }

  async function handleStrongSubmit(
    request: CreatePayoutRequest,
    idempotencyKey: string | undefined,
    fault: TimeoutFault,
  ): Promise<HttpResponseResult> {
    if (idempotencyKey === undefined) {
      // Matches Stripe v1: a POST without Idempotency-Key is accepted but gets no replay
      // protection, so a retry creates a second payout.
      const attempt = await redeemAndExecute(request, undefined, false);
      return attempt.ok
        ? executedResponse(attempt.value, fault)
        : quoteRefusalResponse(attempt.error);
    }

    const canonicalRequest =
      intake && request.payee
        ? await hashRequest({ ...request, payee: request.payee })
        : canonicalJson(request);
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

    // A store error before execution must not leave the key `in_progress` until it expires.
    // `executeNewPayout` never throws, so nothing after a saved payout can reach this release.
    let attempt: Result<ExecutedOutcome, QuoteRefusal>;
    try {
      attempt = await redeemAndExecute(request, idempotencyKey, false);
    } catch (error) {
      await config.store.forgetIdempotencyKey(idempotencyKey, startedAt);
      throw error;
    }
    // Stripe rule: a request that fails before execution saves no result under its key, so the
    // caller can retry the same key with a fresh quote.
    if (!attempt.ok) {
      await config.store.forgetIdempotencyKey(idempotencyKey, startedAt);
      return quoteRefusalResponse(attempt.error);
    }
    await config.store.completeIdempotencyKey(
      idempotencyKey,
      startedAt,
      attempt.value.status,
      attempt.value.body,
    );
    return executedResponse(attempt.value, fault);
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

    const attempt = await redeemAndExecute(request, idempotencyKey, true);
    return attempt.ok
      ? executedResponse(attempt.value, fault)
      : quoteRefusalResponse(attempt.error);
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

      const wrongField = chainFieldError(parsed.data);
      if (wrongField !== undefined) {
        return {
          kind: 'json_error',
          status: 400,
          body: makeErrorBody('validation_error', wrongField),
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
