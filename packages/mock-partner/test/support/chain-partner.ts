// A partner in chain mode on the fake chain, with time that only the test moves.
import type { Clock } from '@allowance-vault/client';
import type { Address } from '@solana/kit';
import {
  createMockPartner,
  InMemoryPayoutStore,
  payoutSchema,
  type MockPartnerConfig,
  type Payout,
} from '../../src/index.js';
import { AMOUNT, attester, DETAILS, MINT, SALT_HEX, SETTLEMENT } from './claims.js';
import { FakeChain } from './fake-chain.js';
import { createQuoteId, postPayout, readAs } from './requests.js';

export interface TestClock extends Clock {
  advance(milliseconds: number): void;
}

export function testClock(): TestClock {
  let now = 0;
  return {
    now: () => now,
    advance: (milliseconds) => {
      now += milliseconds;
    },
    async sleep(milliseconds) {
      now += milliseconds;
      // Lets other work run, as a real sleep would.
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

export const payee = (details = DETAILS, saltHex = SALT_HEX) => ({ details, saltHex });

export const claimBody = (claim: Address, overrides: Record<string, unknown> = {}) => ({
  amount: String(AMOUNT),
  currency: 'USDC',
  reference: claim,
  metadata: { claimId: claim },
  payee: payee(),
  ...overrides,
});

export async function startChainPartner(
  config: Partial<MockPartnerConfig> = {},
  onError: (context: string, error: unknown) => void = () => {},
) {
  const chain = new FakeChain();
  const clock = testClock();
  const errors: string[] = [];
  const store = new InMemoryPayoutStore();
  const partner = createMockPartner({
    mode: 'strong',
    store,
    now: () => Number(chain.nowSeconds) * 1000,
    chain: {
      rpc: chain.rpc,
      accounts: chain.accounts,
      attester,
      settlement: SETTLEMENT,
      mints: new Set([MINT]),
      clock,
      intervalMs: 1000,
      maxWaitMs: 8000,
      landingLimits: { intervalMs: 100, watchLimitMs: 500 },
      onError: (context, error) => {
        errors.push(context);
        onError(context, error);
      },
    },
    ...config,
  });
  const worker = partner.claims;
  if (worker === undefined) throw new Error('no claim worker in chain mode');

  // One quote per claim, so that a repeated call is the same request.
  const quotes = new Map<Address, Promise<string>>();
  const quoteFor = (claim: Address): Promise<string> => {
    const known = quotes.get(claim);
    if (known) return known;
    const created = createQuoteId(partner.app, { sourceAmount: String(AMOUNT) });
    quotes.set(claim, created);
    return created;
  };

  const pay = async (claim: Address, overrides: Record<string, unknown> = {}, key?: string) =>
    postPayout(
      partner.app,
      claimBody(claim, { quoteId: await quoteFor(claim), ...overrides }),
      key,
    );

  return {
    chain,
    clock,
    errors,
    store,
    partner,
    worker,
    pay,
    async accept(claim: Address, overrides: Record<string, unknown> = {}): Promise<Payout> {
      const response = await pay(claim, overrides, `key-${claim}`);
      if (response.status !== 201) throw new Error(`refused: ${await response.text()}`);
      return readAs(response, payoutSchema);
    },
    /** Ticks with the longest wait between, until the chain and the payouts stop changing. */
    async settle(rounds = 8): Promise<void> {
      for (let round = 0; round < rounds; round += 1) {
        await worker.tick();
        clock.advance(8000);
      }
    },
    async status(claim: Address): Promise<string | undefined> {
      return (await store.findClaimPayout(claim))?.payout.status;
    },
  };
}
export type ChainPartner = Awaited<ReturnType<typeof startChainPartner>>;
