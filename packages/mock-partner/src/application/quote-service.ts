import type { PayoutStore } from './ports.js';
import { parseCreateQuoteRequest } from './schemas.js';
import type { PartnerErrorBody, PartnerErrorCode } from '../domain/errors.js';
import type { CreatePayoutRequest } from '../domain/payout.js';
import {
  QUOTE_SOURCE_CURRENCY,
  assertValidBaseRate,
  isExpired,
  quotedRate,
  resolveFx,
  targetPaise,
  QUOTE_TARGET_CURRENCY,
  type FxConfig,
  type Quote,
} from '../domain/quote.js';
import { err, ok, type Result } from '../domain/result.js';

export interface QuoteServiceConfig {
  readonly store: PayoutStore;
  readonly newQuoteId: () => string;
  readonly now: () => number;
  readonly fx?: Partial<FxConfig> | undefined;
}

export interface QuoteRefusal {
  readonly status: 400 | 404 | 409 | 422 | 500;
  readonly body: PartnerErrorBody;
}

export type CreateQuoteOutcome =
  | { readonly status: 201; readonly body: Quote }
  | { readonly status: 400; readonly body: PartnerErrorBody };

export interface QuoteService {
  create(rawBody: unknown): Promise<CreateQuoteOutcome>;
  /**
   * Checks the quote named by a payout request, before anything is debited. `ok(undefined)` means
   * the request names no quote. It binds nothing: the store checks use and expiry again when the
   * payout is saved, which is where the quote is consumed.
   */
  redeem(request: CreatePayoutRequest): Promise<Result<Quote | undefined, QuoteRefusal>>;
  /** Test hook: only quotes created afterwards use the new rate. */
  setBaseRate(paisePerUsdc: bigint): void;
}

export function quoteExpiredRefusal(quoteId: string): QuoteRefusal {
  return {
    status: 422,
    body: { error: { code: 'quote_expired', message: `quote ${quoteId} has expired` } },
  };
}

export function quoteUsedRefusal(quoteId: string): QuoteRefusal {
  return {
    status: 409,
    body: {
      error: {
        code: 'quote_already_used',
        message: `quote ${quoteId} was already used by a payout`,
      },
    },
  };
}

function refusal(status: QuoteRefusal['status'], code: PartnerErrorCode, message: string) {
  return err<QuoteRefusal>({ status, body: { error: { code, message } } });
}

export function createQuoteService(config: QuoteServiceConfig): QuoteService {
  const policy = resolveFx(config.fx);
  let baseRate = policy.baseRatePaisePerUsdc;

  return {
    async create(rawBody) {
      const parsed = parseCreateQuoteRequest(rawBody);
      if (!parsed.ok) {
        return {
          status: 400,
          body: { error: { code: 'validation_error', message: parsed.message } },
        };
      }
      const rate = quotedRate(baseRate, policy.spreadBps);
      const target = targetPaise(BigInt(parsed.data.sourceAmount), rate);
      // Keep this refusal (400 validation_error, "amount too small to quote"): a quote that floors
      // to 0 paise would let a payout debit USDC and deliver nothing.
      if (target <= 0n) {
        return {
          status: 400,
          body: { error: { code: 'validation_error', message: 'amount too small to quote' } },
        };
      }
      const createdAt = config.now();
      const quote: Quote = {
        id: config.newQuoteId(),
        sourceAmount: parsed.data.sourceAmount,
        sourceCurrency: QUOTE_SOURCE_CURRENCY,
        targetAmount: String(target),
        targetCurrency: QUOTE_TARGET_CURRENCY,
        ratePaisePerUsdc: String(rate),
        createdAt,
        expiresAt: createdAt + policy.quoteTtlMs,
      };
      await config.store.saveQuote(quote);
      return { status: 201, body: quote };
    },

    async redeem(request) {
      if (request.quoteId === undefined) {
        return ok(undefined);
      }
      const quote = await config.store.findQuote(request.quoteId);
      if (!quote) {
        return refusal(404, 'quote_not_found', `quote ${request.quoteId} not found`);
      }
      if (request.amount !== quote.sourceAmount || request.currency !== quote.sourceCurrency) {
        return refusal(400, 'validation_error', 'amount and currency must match the quote');
      }
      // Use before expiry: `quote_expired` tells the caller nothing was paid with this quote.
      if (await config.store.isQuoteConsumed(quote.id)) {
        return err(quoteUsedRefusal(quote.id));
      }
      if (isExpired(quote, config.now())) {
        return err(quoteExpiredRefusal(quote.id));
      }
      return ok(quote);
    },

    setBaseRate(paisePerUsdc) {
      assertValidBaseRate(paisePerUsdc, policy.spreadBps);
      baseRate = paisePerUsdc;
    },
  };
}
