import * as vault from '@allowance-vault/client';
import { address, none, some } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { checkClaim, type ClaimCheckInput } from '../../src/domain/claim-check.js';
import {
  AMOUNT,
  attester,
  claimAccounts,
  DETAILS,
  MINT,
  NOW_SECONDS,
  OTHER_MINT,
  SALT_HEX,
  SETTLEMENT,
  stranger,
  type ThreeAccounts,
} from '../support/claims.js';

const config = { attester: attester.address, settlement: SETTLEMENT, mints: new Set([MINT]) };

type Request = ClaimCheckInput['request'];

function check(accounts: ThreeAccounts, request: Partial<Request> = {}) {
  return checkClaim({
    request: {
      reference: accounts.claim.address,
      amount: String(AMOUNT),
      currency: 'USDC',
      payee: { details: DETAILS, saltHex: SALT_HEX },
      ...request,
    },
    accounts: {
      claim: accounts.claim.account,
      allowance: accounts.allowance,
      route: accounts.route,
    },
    config,
    nowSeconds: NOW_SECONDS,
  });
}

const refused = (reason: string) => ({ kind: 'refused', reason });
const foreign = { owner: stranger.address };

const kindAt = async (expiresAt: bigint) =>
  (await check(await claimAccounts({ claim: { expiresAt } }))).kind;

describe('checkClaim', () => {
  it('accepts an approved claim that is ours in every term', async () => {
    const accounts = await claimAccounts();

    expect(await check(accounts)).toEqual({
      kind: 'accepted',
      claim: {
        claim: accounts.claim.address,
        allowance: accounts.allowance.address,
        route: accounts.route.address,
        mint: MINT,
        destination: SETTLEMENT,
        amount: AMOUNT,
      },
    });
  });

  it.each<[string, Parameters<typeof claimAccounts>[0], string]>([
    ['a foreign destination', { route: { destination: stranger.address } }, 'foreign_destination'],
    ['a foreign attester', { route: { attester: some(stranger.address) } }, 'foreign_attester'],
    ['no attester', { route: { attester: none() } }, 'foreign_attester'],
    ['a wallet route', { route: { kind: vault.RouteKind.Wallet } }, 'wallet_route'],
    ['a worthless mint', { allowance: { mint: OTHER_MINT } }, 'foreign_mint'],
    ['an amount one unit more', { claim: { amount: AMOUNT + 1n } }, 'amount_mismatch'],
    ['an amount one unit less', { claim: { amount: AMOUNT - 1n } }, 'amount_mismatch'],
  ])('refuses %s', async (_attack, fields, reason) => {
    expect(await check(await claimAccounts(fields))).toEqual(refused(reason));
  });

  it('calls a claim over from its expiry on, and not a second before', async () => {
    expect(await kindAt(NOW_SECONDS - 1n)).toBe('ended');
    expect(await kindAt(NOW_SECONDS)).toBe('ended');
    expect(await kindAt(NOW_SECONDS + 1n)).toBe('accepted');
  });

  it('refuses another payee', async () => {
    const accounts = await claimAccounts();
    const payee = { details: 'upi:mallory@okbank', saltHex: SALT_HEX };

    expect(await check(accounts, { payee })).toEqual(refused('payee_mismatch'));
  });

  it('refuses the right payee with the wrong salt', async () => {
    const accounts = await claimAccounts();
    const payee = { details: DETAILS, saltHex: '08'.repeat(32) };

    expect(await check(accounts, { payee })).toEqual(refused('payee_mismatch'));
  });

  it('refuses another currency', async () => {
    expect(await check(await claimAccounts(), { currency: 'INR' })).toEqual(
      refused('amount_mismatch'),
    );
  });

  it.each(['claim', 'allowance', 'route'] as const)(
    'refuses a %s account of another program',
    async (name) => {
      const accounts = await claimAccounts();
      const account = { ...accounts[name].account, ...foreign };

      expect(await check({ ...accounts, [name]: { ...accounts[name], account } })).toEqual(
        refused('not_our_account'),
      );
    },
  );

  it('refuses a claim naming another allowance`s route', async () => {
    const accounts = await claimAccounts();
    const other = await vault.findAllowanceAddress(stranger.address, 1n);
    const theirs = await vault.findRouteAddress(other, 0);
    const moved = await claimAccounts({ claim: { route: theirs }, route: { allowance: other } });

    expect(await check({ ...moved, route: { ...moved.route, address: theirs } })).toEqual(
      refused('wrong_accounts'),
    );
    // Also when the accounts read are not those the claim names.
    expect(await check({ ...accounts, route: { ...accounts.route, address: theirs } })).toEqual(
      refused('wrong_accounts'),
    );
  });

  it.each(['claim', 'allowance', 'route'] as const)(
    'refuses a %s at an address its seeds do not give',
    async (name) => {
      const accounts = await claimAccounts();
      const elsewhere = address('Stake11111111111111111111111111111111111111');
      // Keep the links consistent, so only the derivation can catch it.
      const claim = {
        ...(name === 'allowance' ? { allowance: elsewhere } : {}),
        ...(name === 'route' ? { route: elsewhere } : {}),
      };
      const route = name === 'allowance' ? { allowance: elsewhere } : {};
      const built = await claimAccounts({ claim, route });
      const moved = { ...built, [name]: { ...built[name], address: elsewhere } };

      expect(await check(moved, { reference: moved.claim.address })).toEqual(
        refused('wrong_accounts'),
      );
      expect(await check(accounts, { reference: elsewhere })).toEqual(refused('wrong_accounts'));
    },
  );

  it.each([
    vault.ClaimState.Released,
    vault.ClaimState.PartnerConfirmed,
    vault.ClaimState.PayoutFailed,
    vault.ClaimState.Refunded,
  ])('refuses a claim in state %i that we have no payout for', async (state) => {
    // Also past its expiry: `ended` would refund a claim we may already have paid.
    for (const expiresAt of [NOW_SECONDS + 86_400n, NOW_SECONDS, NOW_SECONDS - 1n]) {
      expect(await check(await claimAccounts({ claim: { state, expiresAt } }))).toEqual(
        refused('already_released'),
      );
    }
  });

  it.each([vault.ClaimState.Rejected, vault.ClaimState.Cancelled, vault.ClaimState.Expired])(
    'calls state %i ended',
    async (state) => {
      for (const expiresAt of [NOW_SECONDS + 86_400n, NOW_SECONDS - 1n]) {
        const accounts = await claimAccounts({ claim: { state, expiresAt } });
        expect(await check(accounts)).toMatchObject({ kind: 'ended' });
      }
    },
  );

  it('says `not yet` to a claim that is still `Requested`', async () => {
    const accounts = await claimAccounts({ claim: { state: vault.ClaimState.Requested } });

    expect(await check(accounts)).toEqual({ kind: 'not_yet' });
  });

  it.each(['claim', 'allowance', 'route'] as const)(
    'says `not yet` while the %s is not there',
    async (name) => {
      const accounts = await claimAccounts();
      const input = {
        claim: accounts.claim.account,
        allowance: accounts.allowance,
        route: accounts.route,
        [name]: name === 'claim' ? null : { ...accounts[name], account: null },
      };
      const verdict = await checkClaim({
        request: {
          reference: accounts.claim.address,
          amount: String(AMOUNT),
          currency: 'USDC',
          payee: { details: DETAILS, saltHex: SALT_HEX },
        },
        accounts: input,
        config,
        nowSeconds: NOW_SECONDS,
      });

      expect(verdict).toEqual({ kind: 'not_yet' });
    },
  );
});
