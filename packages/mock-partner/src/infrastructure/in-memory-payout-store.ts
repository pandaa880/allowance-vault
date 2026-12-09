import type {
  IdempotencyClaimResult,
  IdempotencyRecord,
  InProgressIdempotencyRecord,
  PartnerHttpStatus,
  PayoutStore,
  ReversePayoutOutcome,
} from '../application/ports.js';
import type { Payout, ReversalReason } from '../domain/payout.js';
import type { Quote } from '../domain/quote.js';

export class InMemoryPayoutStore implements PayoutStore {
  readonly #idempotency = new Map<string, IdempotencyRecord>();
  readonly #payoutsById = new Map<string, Payout>();
  readonly #payoutsByReference = new Map<string, Payout[]>();
  readonly #dedupeByReference = new Map<string, string>();
  readonly #quotes = new Map<string, Quote>();
  readonly #consumedQuotes = new Map<string, string>();

  async claimIdempotencyKey(
    record: InProgressIdempotencyRecord,
    nowMs: number,
  ): Promise<IdempotencyClaimResult> {
    const existing = this.#idempotency.get(record.key);
    if (existing && nowMs < existing.expiresAt) {
      return { outcome: 'exists', record: existing };
    }
    this.#idempotency.set(record.key, {
      state: 'in_progress',
      key: record.key,
      canonicalRequest: record.canonicalRequest,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    });
    return { outcome: 'claimed' };
  }

  async completeIdempotencyKey(
    key: string,
    startedAt: number,
    responseStatus: PartnerHttpStatus,
    responseBody: unknown,
  ): Promise<void> {
    const existing = this.#idempotency.get(key);
    if (!existing || existing.createdAt !== startedAt) {
      return;
    }
    this.#idempotency.set(key, {
      state: 'completed',
      key: existing.key,
      canonicalRequest: existing.canonicalRequest,
      createdAt: existing.createdAt,
      expiresAt: existing.expiresAt,
      responseStatus,
      responseBody,
    });
  }

  async forgetIdempotencyKey(key: string, startedAt?: number): Promise<void> {
    const existing = this.#idempotency.get(key);
    if (startedAt !== undefined && existing?.createdAt !== startedAt) {
      return;
    }
    this.#idempotency.delete(key);
  }

  async savePayout(payout: Payout, options?: { readonly registerDedupe?: boolean }): Promise<void> {
    this.#payoutsById.set(payout.id, payout);
    const list = this.#payoutsByReference.get(payout.reference);
    if (list) {
      list.push(payout);
    } else {
      this.#payoutsByReference.set(payout.reference, [payout]);
    }
    if (options?.registerDedupe) {
      this.#dedupeByReference.set(payout.reference, payout.id);
    }
  }

  async findPayoutById(id: string): Promise<Payout | undefined> {
    return this.#payoutsById.get(id);
  }

  async findLatestPayoutByReference(reference: string): Promise<Payout | undefined> {
    const list = this.#payoutsByReference.get(reference);
    if (!list || list.length === 0) {
      return undefined;
    }
    return list[list.length - 1];
  }

  async findDedupedPayoutByReference(reference: string): Promise<Payout | undefined> {
    const id = this.#dedupeByReference.get(reference);
    if (!id) {
      return undefined;
    }
    return this.#payoutsById.get(id);
  }

  async listPayoutsByReference(reference: string): Promise<readonly Payout[]> {
    return [...(this.#payoutsByReference.get(reference) ?? [])];
  }

  async forgetReferenceDedupe(reference: string): Promise<void> {
    this.#dedupeByReference.delete(reference);
  }

  async listPayouts(): Promise<readonly Payout[]> {
    return [...this.#payoutsById.values()];
  }

  async saveQuote(quote: Quote): Promise<void> {
    this.#quotes.set(quote.id, quote);
  }

  async findQuote(id: string): Promise<Quote | undefined> {
    return this.#quotes.get(id);
  }

  async isQuoteConsumed(quoteId: string): Promise<boolean> {
    return this.#consumedQuotes.has(quoteId);
  }

  async consumeQuote(quoteId: string, payoutId: string): Promise<boolean> {
    // Check and set with no await between them: JS runs this to completion, so one caller wins.
    if (this.#consumedQuotes.has(quoteId)) {
      return false;
    }
    this.#consumedQuotes.set(quoteId, payoutId);
    return true;
  }

  async reversePayout(
    id: string,
    reason: ReversalReason,
    reversedAt: number,
  ): Promise<ReversePayoutOutcome> {
    // Read, check and write with no await between them, so concurrent reversals cannot both win.
    const payout = this.#payoutsById.get(id);
    if (!payout) {
      return { kind: 'not_found' };
    }
    if (payout.status === 'reversed') {
      return { kind: 'already_reversed', payout };
    }
    if (payout.status !== 'paid') {
      return { kind: 'invalid_state', status: payout.status };
    }
    const reversed: Payout = { ...payout, status: 'reversed', reversedAt, reversalReason: reason };
    // Overwrite in every index without adding a second entry.
    this.#payoutsById.set(id, reversed);
    const list = this.#payoutsByReference.get(reversed.reference);
    const index = list?.findIndex((saved) => saved.id === id) ?? -1;
    if (list && index !== -1) {
      list[index] = reversed;
    }
    return { kind: 'reversed', payout: reversed };
  }
}
