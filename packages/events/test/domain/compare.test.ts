import { ClaimState } from '@allowance-vault/client';
import { describe, expect, it } from 'vitest';
import { decodeEventData, type ChainEventBody } from '../../src/domain/chain-events.js';
import {
  compareWithChain,
  openClaimNumbers,
  type ChainAccounts,
} from '../../src/domain/compare.js';
import { FakeChain } from '../support/fake-chain.js';
import { FakeVault } from '../support/fake-vault.js';

interface Seen {
  readonly slot: bigint;
  readonly body: ChainEventBody;
}

const world = await FakeVault.open(new FakeChain());

const seen = (slot: bigint, data: Uint8Array): Seen => ({ slot, body: decodeEventData(data) });

const funded = (slot: bigint, trackedFunds: bigint) => {
  world.trackedFunds = trackedFunds;
  return seen(slot, world.event('Funded').data);
};

const created = seen(0n, world.event('AllowanceCreated').data);

const accounts = (changes: Partial<ChainAccounts> = {}): ChainAccounts => ({
  nextClaim: 0n,
  rulesVersion: 1n,
  trackedFunds: 0n,
  claims: new Map(),
  ...changes,
});

describe('the comparison with the accounts', () => {
  it('finds nothing wrong with a new allowance', () => {
    expect(compareWithChain([created], accounts())).toEqual([]);
  });

  it('needs exactly one creation, or the start of the history is missing', () => {
    expect(compareWithChain([], accounts())).toEqual([{ name: 'creation', events: 0 }]);
    expect(compareWithChain([created, created], accounts())).toEqual([
      { name: 'creation', events: 2 },
    ]);
  });

  it('accepts any fund value of the newest slot that has one, and no older one', () => {
    const events = [created, funded(1n, 10n), funded(2n, 30n), funded(2n, 20n)];

    expect(compareWithChain(events, accounts({ trackedFunds: 30n }))).toEqual([]);
    expect(compareWithChain(events, accounts({ trackedFunds: 20n }))).toEqual([]);
    expect(compareWithChain(events, accounts({ trackedFunds: 10n }))).toEqual([
      { name: 'tracked_funds', chain: 10n, events: [30n, 20n] },
    ]);
  });

  it('names the rules version and the number of claims', () => {
    expect(compareWithChain([created], accounts({ rulesVersion: 2n, nextClaim: 1n }))).toEqual([
      { name: 'rules_version', chain: 2n, events: 1n },
      { name: 'claim_count', chain: 1n, events: 0n },
      { name: 'claim_missing', number: 0n },
    ]);
  });

  it('names a claim in another state and a claim whose account is gone', async () => {
    const chain = new FakeChain();
    const own = await FakeVault.open(chain);
    await own.request(3n);
    own.create();
    const events = chain.transactions.flatMap((tx) =>
      tx.inner.flatMap((group) => group.instructions.map((i) => seen(tx.slot, i.data))),
    );
    const open = (state: ClaimState | null) =>
      accounts({ nextClaim: 1n, claims: new Map([[0n, state]]) });

    expect(compareWithChain(events, open(ClaimState.Approved))).toEqual([]);
    expect(compareWithChain(events, open(ClaimState.Released))).toEqual([
      { name: 'claim_state', number: 0n, chain: ClaimState.Released, events: ClaimState.Approved },
    ]);
    expect(compareWithChain(events, open(null))).toEqual([{ name: 'claim_missing', number: 0n }]);
    own.cancel(0n);
    const closing = seen(99n, own.event('ClaimClosed', 0n).data);
    expect(compareWithChain([...events, closing], accounts({ nextClaim: 1n }))).toEqual([
      {
        name: 'closed_claim',
        number: 0n,
        chain: ClaimState.Cancelled,
        events: ClaimState.Approved,
      },
    ]);
    const closed = [...events, seen(98n, own.event('ClaimCancelled', 0n).data), closing];
    expect(openClaimNumbers(closed, 1n)).toEqual([]);
    expect(compareWithChain(closed, accounts({ nextClaim: 1n }))).toEqual([]);
  });
});
