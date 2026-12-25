// Accounts as the chain would hold them, encoded with the generated client.
import * as vault from '@allowance-vault/client';
import {
  address,
  generateKeyPairSigner,
  getAddressEncoder,
  none,
  some,
  type Address,
} from '@solana/kit';
import type { RawAccount } from '../../src/domain/vault-accounts.js';

export const DETAILS = 'upi:amma@okbank';
export const SALT_HEX = '07'.repeat(32);
export const SALT = new Uint8Array(32).fill(7);
export const AMOUNT = 120_000_000n;
export const NOW_SECONDS = 1_800_000_000n;

export const [attester, stranger] = await Promise.all([
  generateKeyPairSigner(),
  generateKeyPairSigner(),
]);
export const MINT = address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
export const OTHER_MINT = address('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB');
export const SENDER = address('Vote111111111111111111111111111111111111111');
export const SETTLEMENT = await vault.findTokenAccountAddress(attester.address, MINT);

export const owned = (data: ArrayLike<number>): RawAccount => ({
  owner: vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS,
  data: new Uint8Array(data),
});

export function tokenAccount(owner: Address, mint: Address = MINT): RawAccount {
  const data = new Uint8Array(165);
  data.set(getAddressEncoder().encode(mint), 0);
  data.set(getAddressEncoder().encode(owner), 32);
  data[108] = 1;
  return { owner: vault.TOKEN_PROGRAM_ADDRESS, data };
}

export function allowanceData(fields: Partial<vault.AllowanceArgs> = {}) {
  return vault.getAllowanceEncoder().encode({
    sender: SENDER,
    id: 1n,
    spender: none(),
    guardian: none(),
    mint: MINT,
    withdrawalWallet: SENDER,
    cap: 500_000_000n,
    threshold: 200_000_000n,
    paused: false,
    rulesVersion: 0n,
    periodAnchor: 0n,
    periodLength: 2_592_000n,
    periodIndex: 0n,
    periodUsed: 0n,
    trackedFunds: 600_000_000n,
    everFunded: true,
    nextRoute: 1,
    nextClaim: 1n,
    pendingClaim: none(),
    guardianLeaveAt: none(),
    queued: none(),
    undo: none(),
    bumps: { allowance: 255, vault: 255, rentReserve: 255 },
    ...fields,
  });
}

export function routeData(allowance: Address, fields: Partial<vault.RouteArgs> = {}) {
  return vault.getRouteEncoder().encode({
    allowance,
    number: 0,
    kind: vault.RouteKind.AdBankWire,
    destination: SETTLEMENT,
    attester: some(attester.address),
    active: true,
    bump: 255,
    ...fields,
  });
}

export function claimData(
  links: { allowance: Address; route: Address },
  fields: Partial<vault.ClaimArgs> & { readonly billerHash: vault.ClaimArgs['billerHash'] },
) {
  return vault.getClaimEncoder().encode({
    ...links,
    number: 0n,
    requester: SENDER,
    amount: AMOUNT,
    periodIndex: 0n,
    rulesVersion: 0n,
    state: vault.ClaimState.Approved,
    requestedAt: NOW_SECONDS - 100n,
    expiresAt: NOW_SECONDS + 86_400n,
    releasedAt: none(),
    receiptHash: none(),
    bump: 255,
    ...fields,
  });
}

/** The three accounts of claim `number`, at their derived addresses. */
export async function claimAccounts({
  number = 0n,
  salt = SALT,
  details = DETAILS,
  claim = {},
  route = {},
  allowance = {},
}: {
  number?: bigint;
  salt?: Uint8Array;
  details?: string;
  claim?: Partial<vault.ClaimArgs>;
  route?: Partial<vault.RouteArgs>;
  allowance?: Partial<vault.AllowanceArgs>;
} = {}) {
  const allowanceAddress = await vault.findAllowanceAddress(SENDER, 1n);
  const routeAddress = await vault.findRouteAddress(allowanceAddress, 0);
  const claimAddress = await vault.findClaimAddress(allowanceAddress, number);
  const billerHash = await vault.billerHash(salt, details);
  return {
    claim: {
      address: claimAddress,
      account: owned(
        claimData(
          { allowance: allowanceAddress, route: routeAddress },
          { number, billerHash, ...claim },
        ),
      ),
    },
    allowance: { address: allowanceAddress, account: owned(allowanceData(allowance)) },
    route: { address: routeAddress, account: owned(routeData(allowanceAddress, route)) },
  };
}
export type ThreeAccounts = Awaited<ReturnType<typeof claimAccounts>>;
