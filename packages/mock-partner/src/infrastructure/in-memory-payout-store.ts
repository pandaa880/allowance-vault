import type {
  IdempotencyClaimResult,
  IdempotencyRecord,
  InProgressIdempotencyRecord,
  PartnerHttpStatus,
  PayoutStore,
} from '../application/ports.js';
import type { Payout } from '../domain/payout.js';
import type { Quote } from '../domain/quote.js';

export class InMemoryPayoutStore implements PayoutStore {
  readonly #idempotency = new Map<string, IdempotencyRecord>();
  readonly #payoutsById = new Map<string, Payout>();
  readonly #payoutsByReference = new Map<string, Payout[]>();
  readonly #dedupeByReference = new Map<string, string>();
  readonly #quotes = new Map<string, Quote>();
  readonly #quoteBindings = new Map<string, string>();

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

  async forgetIdempotencyKey(key: string): Promise<void> {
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

  async replacePayout(payout: Payout): Promise<void> {
    this.#payoutsById.set(payout.id, payout);
    const list = this.#payoutsByReference.get(payout.reference);
    const index = list?.findIndex((saved) => saved.id === payout.id) ?? -1;
    if (list && index !== -1) {
      list[index] = payout;
    }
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

  async bindQuote(id: string, reference: string): Promise<boolean> {
    const bound = this.#quoteBindings.get(id);
    if (bound !== undefined) {
      return bound === reference;
    }
    this.#quoteBindings.set(id, reference);
    return true;
  }
}
