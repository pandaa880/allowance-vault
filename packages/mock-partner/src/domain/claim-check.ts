// What the partner checks before it accepts a claim (ADR 0016, "What the partner must check").
// Everything comes from its own configuration and the finalized accounts, never from the caller.
import {
  billerHash,
  ClaimState,
  findAllowanceAddress,
  findClaimAddress,
  findRouteAddress,
  RouteKind,
  type Allowance,
  type Claim,
  type Route,
} from '@allowance-vault/client';
import { getBase16Encoder, isSome, type Address } from '@solana/kit';
import type { Payee } from './payout.js';
import { decodeAllowance, decodeClaim, decodeRoute, type RawAccount } from './vault-accounts.js';

export interface PartnerChainTerms {
  /** The partner's key on the route: the only one that can capture. */
  readonly attester: Address;
  /** The partner's token account that captures are paid into. The attester must own it. */
  readonly settlement: Address;
  readonly mints: ReadonlySet<Address>;
}

export type RefusalReason =
  | 'not_our_account'
  | 'wrong_accounts'
  | 'wallet_route'
  | 'foreign_attester'
  | 'foreign_destination'
  | 'foreign_mint'
  | 'amount_mismatch'
  | 'payee_mismatch'
  | 'already_released';

/** What the later steps need; none of it can change on chain. */
export interface AcceptedClaim {
  readonly claim: Address;
  readonly allowance: Address;
  readonly route: Address;
  readonly mint: Address;
  readonly destination: Address;
  readonly amount: bigint;
}

export type ClaimVerdict =
  | { readonly kind: 'accepted'; readonly claim: AcceptedClaim }
  /** Ours, but over with nothing taken: ended on chain, or past the time we could capture it. */
  | { readonly kind: 'ended'; readonly claim: AcceptedClaim }
  | { readonly kind: 'refused'; readonly reason: RefusalReason }
  | { readonly kind: 'not_yet' };

export interface AccountAt {
  readonly address: Address;
  readonly account: RawAccount | null;
}

export interface ClaimCheckInput {
  readonly request: {
    /** The claim's address. */
    readonly reference: string;
    readonly amount: string;
    readonly currency: string;
    readonly payee: Payee;
  };
  readonly accounts: {
    readonly claim: RawAccount | null;
    /** Read at the addresses the claim names. */
    readonly allowance: AccountAt;
    readonly route: AccountAt;
  };
  readonly config: PartnerChainTerms;
  /** Unix seconds. */
  readonly nowSeconds: bigint;
}

interface Decoded {
  readonly claim: Claim;
  readonly allowance: Allowance;
  readonly route: Route;
}

const refused = (reason: RefusalReason): ClaimVerdict => ({ kind: 'refused', reason });
const NOT_YET: ClaimVerdict = { kind: 'not_yet' };

function decodeAll({ accounts }: ClaimCheckInput): Decoded | ClaimVerdict {
  const raw = {
    claim: accounts.claim,
    allowance: accounts.allowance.account,
    route: accounts.route.account,
  };
  if (raw.claim === null || raw.allowance === null || raw.route === null) return NOT_YET;
  const claim = decodeClaim(raw.claim);
  const allowance = decodeAllowance(raw.allowance);
  const route = decodeRoute(raw.route);
  if (claim === undefined || allowance === undefined || route === undefined) {
    return refused('not_our_account');
  }
  return { claim, allowance, route };
}

/** The accounts must be those the claim names, each at the address its own seeds give. */
async function linked(input: ClaimCheckInput, { claim, allowance, route }: Decoded) {
  const { accounts, request } = input;
  const allowanceAddress = accounts.allowance.address;
  if (claim.allowance !== allowanceAddress || route.allowance !== allowanceAddress) return false;
  if (claim.route !== accounts.route.address) return false;
  const [claimAt, allowanceAt, routeAt] = await Promise.all([
    findClaimAddress(claim.allowance, claim.number),
    findAllowanceAddress(allowance.sender, allowance.id),
    findRouteAddress(route.allowance, route.number),
  ]);
  return (
    claimAt === request.reference &&
    allowanceAt === allowanceAddress &&
    routeAt === accounts.route.address
  );
}

function wrongRoute(route: Route, config: PartnerChainTerms): RefusalReason | undefined {
  if (route.kind === RouteKind.Wallet) return 'wallet_route';
  if (!isSome(route.attester) || route.attester.value !== config.attester)
    return 'foreign_attester';
  if (route.destination !== config.settlement) return 'foreign_destination';
  return undefined;
}

async function samePayee(claim: Claim, payee: Payee): Promise<boolean> {
  const salt = getBase16Encoder().encode(payee.saltHex);
  const expected = await billerHash(salt, payee.details);
  return expected.every((byte, index) => byte === claim.billerHash[index]);
}

async function wrongTerms(
  { request, config }: ClaimCheckInput,
  { claim, allowance, route }: Decoded,
): Promise<RefusalReason | undefined> {
  const badRoute = wrongRoute(route, config);
  if (badRoute !== undefined) return badRoute;
  if (!config.mints.has(allowance.mint)) return 'foreign_mint';
  if (request.currency !== 'USDC' || BigInt(request.amount) !== claim.amount) {
    return 'amount_mismatch';
  }
  if (!(await samePayee(claim, request.payee))) return 'payee_mismatch';
  return undefined;
}

type Stage = 'open' | 'ended' | 'released';

const STAGE: Readonly<Record<ClaimState, Stage>> = {
  [ClaimState.Requested]: 'open',
  [ClaimState.Approved]: 'open',
  [ClaimState.Rejected]: 'ended',
  [ClaimState.Cancelled]: 'ended',
  [ClaimState.Expired]: 'ended',
  [ClaimState.Released]: 'released',
  [ClaimState.PartnerConfirmed]: 'released',
  [ClaimState.PayoutFailed]: 'released',
  [ClaimState.Refunded]: 'released',
};

function byState(claim: Claim, accepted: AcceptedClaim, nowSeconds: bigint): ClaimVerdict {
  const stage = STAGE[claim.state];
  if (stage === 'ended') return { kind: 'ended', claim: accepted };
  // Only our key captures, so we have lost our memory of it and may have paid already.
  if (stage === 'released') return refused('already_released');
  if (nowSeconds >= claim.expiresAt) return { kind: 'ended', claim: accepted };
  // The guardian may still approve it, or our node is behind the caller's.
  return claim.state === ClaimState.Approved ? { kind: 'accepted', claim: accepted } : NOT_YET;
}

export async function checkClaim(input: ClaimCheckInput): Promise<ClaimVerdict> {
  const decoded = decodeAll(input);
  if ('kind' in decoded) return decoded;
  if (!(await linked(input, decoded))) return refused('wrong_accounts');
  const wrong = await wrongTerms(input, decoded);
  if (wrong !== undefined) return refused(wrong);
  const { claim, allowance, route } = decoded;
  const accepted: AcceptedClaim = {
    // `linked` proved that the reference is this claim's address.
    claim: await findClaimAddress(claim.allowance, claim.number),
    allowance: claim.allowance,
    route: claim.route,
    mint: allowance.mint,
    destination: route.destination,
    amount: claim.amount,
  };
  return byState(claim, accepted, input.nowSeconds);
}
