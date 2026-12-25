// A pay call in chain mode (ADR 0018, "How the partner works"): check, spend the quote and save a
// `pending` payout in one step. The capture is the worker's job.
import type { ClaimGate, ClaimRequest } from './claim-gate.js';
import type { PayoutEventSink, PayoutStore } from './ports.js';
import {
  quoteExpiredRefusal,
  quoteUsedRefusal,
  type QuoteRefusal,
  type QuoteService,
} from './quote-service.js';
import type { PartnerErrorCode } from '../domain/errors.js';
import { canonicalJson, type Payout } from '../domain/payout.js';
import type { Quote } from '../domain/quote.js';
import { err, ok, type Result } from '../domain/result.js';

export interface ClaimIntakeDeps {
  readonly store: PayoutStore;
  readonly gate: ClaimGate;
  readonly quotes: QuoteService;
  readonly newPayoutId: () => string;
  readonly now: () => number;
  readonly events?: PayoutEventSink | undefined;
  readonly onExecute?:
    | ((ctx: {
        readonly reference: string;
        readonly idempotencyKey: string | undefined;
      }) => Promise<void>)
    | undefined;
}

export interface ClaimAccepted {
  /** 201 for a new payout, 200 for the one the claim already has. */
  readonly status: 200 | 201;
  readonly body: Payout;
}

export type ClaimAnswer = Result<ClaimAccepted, QuoteRefusal>;

export interface ClaimIntake {
  submit(request: ClaimRequest, idempotencyKey: string | undefined): Promise<ClaimAnswer>;
}

/** The request holds personal data, so only its hash is kept. */
export async function hashRequest(request: ClaimRequest): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(request));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const refusal = (status: QuoteRefusal['status'], code: PartnerErrorCode, message: string) =>
  err<QuoteRefusal>({ status, body: { error: { code, message } } });

const notYet = () => refusal(500, 'internal_error', 'the claim cannot be accepted yet');

async function answerKnown(
  deps: ClaimIntakeDeps,
  claim: string,
  requestHash: string,
): Promise<ClaimAnswer | undefined> {
  const known = await deps.store.findClaimPayout(claim);
  if (known === undefined) return undefined;
  if (known.record.requestHash !== requestHash) {
    return refusal(
      409,
      'idempotency_conflict',
      'this claim already has a payout for another request',
    );
  }
  return ok({ status: 200, body: known.payout });
}

function newPayout(
  deps: ClaimIntakeDeps,
  request: ClaimRequest,
  status: 'pending' | 'failed',
  quote: Quote | undefined,
): Payout {
  return {
    id: deps.newPayoutId(),
    amount: request.amount,
    currency: request.currency,
    reference: request.reference,
    status,
    metadata: request.metadata,
    createdAt: deps.now(),
    ...(quote
      ? {
          quoteId: quote.id,
          targetAmount: quote.targetAmount,
          targetCurrency: quote.targetCurrency,
        }
      : {}),
  };
}

async function accept(
  deps: ClaimIntakeDeps,
  request: ClaimRequest,
  requestHash: string,
): Promise<ClaimAnswer> {
  // Before the quote: "quote expired" would tell the caller that nothing was taken, and only the
  // claim can show that.
  const { verdict, slot } = await deps.gate.check(request);
  if (verdict.kind === 'refused') {
    return refusal(422, 'validation_error', `claim refused: ${verdict.reason}`);
  }
  if (verdict.kind === 'not_yet') return notYet();
  const redeemed = await deps.quotes.redeem(request);
  if (!redeemed.ok) return redeemed;
  const quote = redeemed.value;
  const status = verdict.kind === 'ended' ? 'failed' : 'pending';
  const payout = newPayout(deps, request, status, quote);
  const saved = await deps.store.savePayout(payout, {
    claim: { requestHash, claim: verdict.claim, slot },
    ...(quote ? { quote: { id: quote.id, nowMs: payout.createdAt } } : {}),
  });
  if (saved !== 'saved') {
    if (quote === undefined || saved === 'claim_taken') return notYet();
    const refused = saved === 'quote_expired' ? quoteExpiredRefusal : quoteUsedRefusal;
    return err(refused(quote.id));
  }
  deps.events?.publish(payout);
  return ok({ status: 201, body: payout });
}

export function createClaimIntake(deps: ClaimIntakeDeps): ClaimIntake {
  return {
    async submit(request, idempotencyKey) {
      const requestHash = await hashRequest(request);
      const known = () => answerKnown(deps, request.reference, requestHash);
      // First: once accepted, the quote and the chain are never asked again.
      const earlier = await known();
      if (earlier) return earlier;
      await deps.onExecute?.({ reference: request.reference, idempotencyKey });
      const attempt = await accept(deps, request, requestHash);
      // Another call may have accepted the claim while we were reading it.
      return attempt.ok ? attempt : ((await known()) ?? attempt);
    },
  };
}
