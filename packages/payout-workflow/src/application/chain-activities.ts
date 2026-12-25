// Activities that exist only for claims that live on chain (ADR 0018, part B).
import { ApplicationFailure } from '@temporalio/activity';
import {
  InvalidRequest as PartnerInvalidRequest,
  type Payee,
  type Result,
  type SubmitError,
  type EnquireError,
  type PartnerPort,
} from '@allowance-vault/mock-partner';
import type { QuoteRef } from '../domain/fx.js';
import { answerToEnquiry, answerToSubmit } from '../domain/partner-answers.js';
import {
  NEEDS_ATTENTION,
  payoutKeys,
  type ChainEnding,
  type PartnerAnswer,
  type PayoutClaim,
} from '../domain/payout.js';
import { ledgerClaimId } from './chain-claim.js';
import type { ChainClaims, ClaimDetails } from './ports.js';

const inputFailure = (reason: string): ApplicationFailure =>
  ApplicationFailure.nonRetryable(reason, NEEDS_ATTENTION.input);

export function createChainActivities({ chainClaims }: { readonly chainClaims?: ChainClaims }) {
  return {
    /** `claimId` is given where money is booked under it: the two must be one claim. */
    chainEnding: async (claimAddress: string, claimId?: string): Promise<ChainEnding | null> => {
      if (!chainClaims) throw inputFailure('chain mode needs the chainClaims port');
      if (claimId !== undefined && ledgerClaimId(claimAddress) !== claimId.toLowerCase()) {
        throw inputFailure('the claim id is not the one of the claim address');
      }
      return chainClaims.ending(claimAddress);
    },
  };
}

export type ChainActivities = ReturnType<typeof createChainActivities>;

/**
 * The partner was sent personal data, so none of its own words (nor a parser's) may reach the
 * history or a log: an answer keeps its kind and gets a reason made here.
 */
function withoutPartnerText(
  answer: PartnerAnswer,
  call: 'pay call' | 'enquiry',
  reply: Result<unknown, SubmitError | EnquireError>,
): PartnerAnswer {
  if (!('reason' in answer)) return answer;
  const what = reply.ok ? 'unusable payout' : reply.error.kind;
  const status =
    !reply.ok && reply.error.kind === 'UnexpectedStatus' ? ` ${reply.error.status}` : '';
  return { ...answer, reason: `${call}: ${what}${status}` };
}

/** The port's own errors may quote the row they failed on, so they are not passed on. */
async function payeeOf(
  details: ClaimDetails,
  claimAddress: string,
): Promise<Payee | null | 'unreadable'> {
  try {
    const found = await details.find(claimAddress);
    // Only these two fields go to the partner.
    return found === null ? null : { details: found.details, saltHex: found.saltHex };
  } catch {
    return 'unreadable';
  }
}

export async function enquireForClaim(
  partner: PartnerPort,
  claim: PayoutClaim,
  quote: QuoteRef | null,
  claimAddress: string,
): Promise<PartnerAnswer> {
  try {
    const reply = await partner.enquire(claimAddress);
    return withoutPartnerText(answerToEnquiry(reply, claim, quote, claimAddress), 'enquiry', reply);
  } catch (error) {
    if (error instanceof PartnerInvalidRequest) throw inputFailure('the enquiry is invalid');
    return { kind: 'unknown', reason: 'the enquiry failed' };
  }
}

export interface ClaimPayCall {
  readonly partner: PartnerPort;
  readonly claimDetails?: ClaimDetails | undefined;
  readonly claim: PayoutClaim;
  readonly quote: QuoteRef;
  /** The partner's reference for a claim on chain. */
  readonly claimAddress: string;
}

export async function submitForClaim({
  partner,
  claimDetails,
  claim,
  quote,
  claimAddress,
}: ClaimPayCall): Promise<PartnerAnswer> {
  if (!claimDetails) throw inputFailure('chain mode needs the claimDetails port');
  const payee = await payeeOf(claimDetails, claimAddress);
  if (payee === 'unreadable') {
    return { kind: 'unknown', reason: 'the claim details could not be read' };
  }
  if (payee === null) return { kind: 'needs_attention', reason: 'no payee details for the claim' };
  try {
    const reply = await partner.submit({
      idempotencyKey: payoutKeys.partner(claim.claimId),
      amount: claim.amount,
      currency: claim.currency,
      reference: claimAddress,
      quoteId: quote.quoteId,
      payee,
    });
    const answer = answerToSubmit(reply, claim, quote, claimAddress);
    return withoutPartnerText(answer, 'pay call', reply);
  } catch (error) {
    if (error instanceof PartnerInvalidRequest) {
      throw inputFailure('the pay request for the claim is invalid');
    }
    return { kind: 'unknown', reason: 'the pay call failed' };
  }
}
