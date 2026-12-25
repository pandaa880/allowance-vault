import type {
  ClaimPayout,
  ClaimRecord,
  IdempotencyClaimResult,
  IdempotencyRecord,
  InProgressIdempotencyRecord,
  PartnerHttpStatus,
  PayoutStore,
  ReversePayoutOutcome,
  SavePayoutOptions,
  SavePayoutOutcome,
} from '../application/ports.js';
import type { Payout, ReversalReason } from '../domain/payout.js';
import { isExpired, type Quote } from '../domain/quote.js';

export class InMemoryPayoutStore implements PayoutStore {
  readonly #idempotency = new Map<string, IdempotencyRecord>();
  readonly #payoutsById = new Map<string, Payout>();
  readonly #payoutsByReference = new Map<string, Payout[]>();
  readonly #dedupeByReference = new Map<string, string>();
  readonly #quotes = new Map<string, Quote>();
  readonly #consumedQuotes = new Map<string, string>();
  readonly #claims = new Map<string, ClaimRecord & { readonly payoutId: string }>();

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
    const ownsClaim = existing?.state === 'in_progress' && existing.createdAt === startedAt;
    if (startedAt !== undefined && !ownsClaim) {
      return;
    }
    this.#idempotency.delete(key);
  }

  async savePayout(payout: Payout, options?: SavePayoutOptions): Promise<SavePayoutOutcome> {
    // No await anywhere in this method: JS runs it to completion, so the checks, the write and
    // the consume are one atomic step.
    const claim = options?.claim;
    // Before the quote: a second call must never read `quote_expired` as "nothing was taken".
    if (claim && this.#claims.has(claim.claim.claim)) {
      return 'claim_taken';
    }
    const spend = options?.quote;
    const refused = spend && this.#quoteRefusal(spend.id, spend.nowMs);
    if (refused) {
      return refused;
    }
    if (this.#payoutsById.has(payout.id)) {
      throw new Error(`payout ${payout.id} already exists`);
    }
    this.#payoutsById.set(payout.id, payout);
    if (claim) {
      this.#claims.set(claim.claim.claim, { ...claim, payoutId: payout.id });
    }
    const list = this.#payoutsByReference.get(payout.reference);
    if (list) {
      list.push(payout);
    } else {
      this.#payoutsByReference.set(payout.reference, [payout]);
    }
    if (options?.registerDedupe) {
      this.#dedupeByReference.set(payout.reference, payout.id);
    }
    if (spend) {
      this.#consumedQuotes.set(spend.id, payout.id);
    }
    return 'saved';
  }

  #quoteRefusal(
    quoteId: string,
    nowMs: number,
  ): 'quote_expired' | 'quote_already_used' | undefined {
    const quote = this.#quotes.get(quoteId);
    if (!quote) {
      throw new Error(`quote ${quoteId} not found`);
    }
    if (this.#consumedQuotes.has(quoteId)) {
      return 'quote_already_used';
    }
    return isExpired(quote, nowMs) ? 'quote_expired' : undefined;
  }

  async findClaimPayout(claim: string): Promise<ClaimPayout | undefined> {
    const record = this.#claims.get(claim);
    const payout = record && this.#payoutsById.get(record.payoutId);
    return payout ? { payout, record } : undefined;
  }

  async listClaimPayouts(): Promise<readonly ClaimPayout[]> {
    const found = await Promise.all(
      [...this.#claims.keys()].map((claim) => this.findClaimPayout(claim)),
    );
    return found.filter((entry) => entry !== undefined);
  }

  async settlePayout(
    id: string,
    status: 'paid' | 'failed',
    at: number,
  ): Promise<Payout | undefined> {
    const payout = this.#payoutsById.get(id);
    if (payout?.status !== 'pending') {
      return undefined;
    }
    return this.#replace({ ...payout, status, ...(status === 'paid' ? { paidAt: at } : {}) });
  }

  /** Overwrites in every index without adding a second entry. */
  #replace(payout: Payout): Payout {
    this.#payoutsById.set(payout.id, payout);
    const list = this.#payoutsByReference.get(payout.reference);
    const index = list?.findIndex((saved) => saved.id === payout.id) ?? -1;
    if (list && index !== -1) {
      this.#payoutsByReference.set(payout.reference, list.with(index, payout));
    }
    return payout;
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
    if (this.#quotes.has(quote.id)) {
      throw new Error(`quote ${quote.id} already exists`);
    }
    this.#quotes.set(quote.id, quote);
  }

  async findQuote(id: string): Promise<Quote | undefined> {
    return this.#quotes.get(id);
  }

  async isQuoteConsumed(quoteId: string): Promise<boolean> {
    return this.#consumedQuotes.has(quoteId);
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
    return { kind: 'reversed', payout: this.#replace(reversed) };
  }
}
