import { InMemoryPayoutStore, type PayoutStore } from '@allowance-vault/mock-partner';

/**
 * The store of a partner that loses its records: it never remembers that a quote was spent, so a
 * repeated pay call can create a second payout (the mock would otherwise refuse the spent quote).
 */
export function forgetfulQuoteStore(): PayoutStore {
  const store = new InMemoryPayoutStore();
  const save = store.savePayout.bind(store);
  store.savePayout = (payout, options) =>
    save(payout, { registerDedupe: options?.registerDedupe ?? false });
  return store;
}
