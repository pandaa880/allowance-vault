// A claim that lives on chain, and the two ports chain mode reads it through.
import { randomBytes, randomUUID } from 'node:crypto';
import { chainScope, ledgerClaimId } from '../../src/application/chain-claim.js';
import type { ChainClaims, ClaimDetails } from '../../src/application/ports.js';
import type { ChainEnding, PayoutClaim } from '../../src/domain/payout.js';

export const PAYEE = { details: 'upi:amma@okbank', saltHex: '5a'.repeat(32) };
export const PERIOD_CAP = '10000000';

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Shaped as an address; nothing here decodes it. */
export const randomAddress = (): string =>
  Array.from(randomBytes(44), (byte) => BASE58.charAt(byte % BASE58.length)).join('');

export interface ChainCase {
  readonly claim: PayoutClaim;
  readonly address: string;
}

export function chainCase(amount = 1_234_567n, allowance = randomAddress()): ChainCase {
  const address = randomAddress();
  const claim: PayoutClaim = {
    claimId: ledgerClaimId(address),
    scope: chainScope(allowance, 0n),
    currency: 'USDC',
    amount: amount.toString(),
  };
  return { claim, address };
}

export function fakeChain() {
  const endings = new Map<string, ChainEnding>();
  let asked = 0;
  const id = randomUUID();
  const chainClaims: ChainClaims = {
    ending: async (address) => {
      asked += 1;
      return endings.get(address) ?? null;
    },
  };
  const claimDetails: ClaimDetails = { find: async () => PAYEE };
  return {
    id,
    chainClaims,
    claimDetails,
    end: (address: string, ending: ChainEnding): void => void endings.set(address, ending),
    asked: (): number => asked,
  };
}
