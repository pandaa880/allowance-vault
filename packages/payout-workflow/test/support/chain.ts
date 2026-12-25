// A claim that lives on chain, and the two ports chain mode reads it through.
import { randomBytes } from 'node:crypto';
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
  let failures = 0;
  let whileAsked: (() => Promise<unknown>) | undefined;
  const chainClaims: ChainClaims = {
    ending: async (address) => {
      asked += 1;
      if (failures > 0) {
        failures -= 1;
        throw new Error('the chain cannot be read');
      }
      await whileAsked?.();
      return endings.get(address) ?? null;
    },
  };
  const claimDetails: ClaimDetails = { find: async () => PAYEE };
  return {
    chainClaims,
    claimDetails,
    end: (address: string, ending: ChainEnding): void => void endings.set(address, ending),
    asked: (): number => asked,
    /** The next `count` reads throw. */
    failNext: (count: number): void => void (failures = count),
    /** Runs inside each read, before its answer. */
    during: (work: () => Promise<unknown>): void => void (whileAsked = work),
  };
}
