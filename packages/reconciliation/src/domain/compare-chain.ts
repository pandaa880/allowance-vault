// The chain against the ledger and the partner (ADR 0019). Pure.
//
// The window decides what must agree: a finding needs something that happened before its end. What
// the other sides have to show for it may have happened later, since they are all read afterwards
// or checked against the chain, which is read last. When a case is unclear it is reported.
import type { ScopedClaimFacts } from '@allowance-vault/ledger';
import { parseChainScope } from '@allowance-vault/payout-workflow';
import type { ChainAllowance, ChainClaim, ChainFacts } from './chain.js';
import { claimKey } from './claim-key.js';
import type {
  ChainFindingKind,
  ChainState,
  Finding,
  ReportWindow,
  StatementEntry,
} from './report.js';

export interface ChainComparisonInput {
  readonly chain: ChainFacts;
  /** Every ledger claim with a chain scope. */
  readonly ledger: readonly ScopedClaimFacts[];
  /** The whole statement up to the window's end: a claim of any age is compared. */
  readonly lines: readonly StatementEntry[];
  readonly window: ReportWindow;
}

export interface ChainComparison {
  readonly findings: readonly Finding[];
  /** Claims of an allowance whose events are not proven: nothing is done about them. */
  readonly unproven: ReadonlySet<string>;
  /** Claims released before the window's end, with one amount on all three sides. */
  readonly settleable: ReadonlySet<string>;
}

/** One claim as each side has it. */
interface Sides {
  readonly claimId: string;
  readonly chain: ChainClaim | undefined;
  readonly ledger: ScopedClaimFacts | undefined;
  readonly lines: readonly StatementEntry[];
}

const before = (time: number | null | undefined, { to }: ReportWindow): boolean =>
  time !== null && time !== undefined && time < to;

/** The USDC left the vault: whatever follows a release proves it, should that event be missing. */
const releasedAt = (claim: ChainClaim): number | null =>
  claim.releasedAt ?? claim.payoutFailedAt ?? claim.confirmedAt ?? claim.refundedAt;

export function chainStateOf(claim: ChainClaim | undefined): ChainState {
  if (claim === undefined) return 'unknown';
  if (claim.refundedAt !== null) return 'refunded';
  if (claim.uncapturedAt !== null) return 'ended_uncaptured';
  if (claim.payoutFailedAt !== null) return 'payout_failed';
  if (claim.confirmedAt !== null) return 'confirmed';
  return claim.releasedAt === null ? 'open' : 'released';
}

/** When the ledger first showed a payout; `null` if it shows none. */
function paidAt(claim: ScopedClaimFacts | undefined): number | null {
  if (claim === undefined) return null;
  const booked = claim.payouts.map((payout) => payout.bookedAt);
  if (booked.length > 0) return Math.min(...booked);
  const { state } = claim.status;
  return state === 'paid' || state === 'settled' || state === 'reversed' ? claim.statusAt : null;
}

/**
 * When the ledger first booked a return: a refund, or the reserve given back for a payout that
 * will not happen. A refused reserve set nothing aside.
 */
function returnedAt(claim: ScopedClaimFacts | undefined): number | null {
  if (claim === undefined) return null;
  const refunded = claim.refunds.map((refund) => refund.bookedAt);
  if (refunded.length > 0) return Math.min(...refunded);
  const { status, reserve } = claim;
  const gaveBack = status.state === 'failed' && status.reason !== 'reserve_refused';
  return gaveBack && reserve === 0n ? (claim.returnedAt ?? claim.statusAt) : null;
}

/** The ledger still counts the claim as spent or set aside. */
function stillCounted(claim: ScopedClaimFacts): boolean {
  if (claim.reserve > 0n) return true;
  const refunded = new Set(claim.refunds.map((refund) => refund.payoutId));
  if (claim.payouts.some((payout) => !refunded.has(payout.payoutId))) return true;
  return claim.payouts.length === 0 && claim.refunds.length === 0 && paidAt(claim) !== null;
}

function releasedNotBooked({ chain, ledger }: Sides, window: ReportWindow): boolean {
  if (chain === undefined || !before(releasedAt(chain), window)) return false;
  if (paidAt(ledger) !== null) return false;
  const returned = returnedAt(ledger);
  // A return booked before the end without a refund on chain is `refund_not_on_chain` instead.
  return returned === null || (chain.refundedAt === null && !before(returned, window));
}

function refundNotOnChain({ chain, ledger }: Sides, window: ReportWindow): boolean {
  if (chain === undefined || chain.refundedAt !== null) return false;
  if (!before(returnedAt(ledger), window)) return false;
  // A reserve given back for a claim that ended with nothing taken is as it should be.
  return (ledger?.refunds.length ?? 0) > 0 || chain.uncapturedAt === null;
}

function amountMismatch({ chain, ledger, lines }: Sides, window: ReportWindow): boolean {
  if (chain === undefined || !before(chain.requestedAt, window)) return false;
  const inLedger =
    ledger !== undefined &&
    before(ledger.openedAt, window) &&
    ledger.record.amount !== chain.amount;
  return inLedger || lines.some((line) => line.amount !== chain.amount);
}

/** Settling is final, so it asks for agreement itself: no finding is not enough. */
function allAgree({ chain, ledger, lines }: Sides, window: ReportWindow): boolean {
  if (chain === undefined || ledger === undefined || lines.length === 0) return false;
  if (!['released', 'confirmed'].includes(chainStateOf(chain))) return false;
  return (
    before(releasedAt(chain), window) &&
    [ledger.record, ...lines].every(
      ({ amount, currency }) => amount === chain.amount && currency === 'USDC',
    )
  );
}

type Check = (sides: Sides, window: ReportWindow) => boolean;

/** The findings for a claim the chain shows as ours. */
const CHECKS: ReadonlyArray<readonly [ChainFindingKind, Check]> = [
  ['released_not_booked', releasedNotBooked],
  [
    'booked_not_released',
    ({ chain, ledger }, window) =>
      chain !== undefined && releasedAt(chain) === null && before(paidAt(ledger), window),
  ],
  [
    'captured_not_at_partner',
    ({ chain, lines }, window) =>
      chain !== undefined &&
      before(releasedAt(chain), window) &&
      chain.refundedAt === null &&
      lines.length === 0,
  ],
  [
    'confirmed_not_at_partner',
    ({ chain, lines }, window) => before(chain?.confirmedAt, window) && lines.length === 0,
  ],
  ['chain_amount_mismatch', amountMismatch],
  [
    'refund_not_booked',
    ({ chain, ledger }, window) =>
      before(chain?.refundedAt, window) && ledger !== undefined && stillCounted(ledger),
  ],
  ['refund_not_on_chain', refundNotOnChain],
  [
    'reserve_after_ending',
    ({ chain, ledger }, window) =>
      before(chain?.uncapturedAt, window) && (ledger?.reserve ?? 0n) > 0n,
  ],
  [
    'payout_failed_on_chain',
    ({ chain, ledger, lines }, window) =>
      before(chain?.payoutFailedAt, window) && (paidAt(ledger) !== null || lines.length > 0),
  ],
];

/**
 * For a ledger claim the chain does not show as ours: a paid one, and also one that holds money
 * aside, since nothing on chain could ever end it.
 */
const UNKNOWN_CHECKS: ReadonlyArray<readonly [ChainFindingKind, Check]> = [
  [
    'booked_not_released',
    ({ ledger }, window) =>
      before(paidAt(ledger), window) ||
      ((ledger?.reserve ?? 0n) > 0n && before(ledger?.reservedAt, window)),
  ],
  [
    'refund_not_on_chain',
    ({ ledger }, window) => ledger?.refunds.some((r) => before(r.bookedAt, window)) ?? false,
  ],
];

function claimFinding(kind: ChainFindingKind, sides: Sides): Finding {
  const { claimId, chain, ledger, lines } = sides;
  const line = lines[0];
  const payoutId = ledger?.payouts[0]?.payoutId ?? line?.payoutId ?? '';
  return {
    kind,
    claimId,
    payoutId,
    ...(chain && { claimAddress: chain.claimAddress, chainAmount: chain.amount }),
    chainState: chainStateOf(chain),
    ...(ledger && { ledgerAmount: ledger.record.amount, ledgerCurrency: ledger.record.currency }),
    ...(line && { statementAmount: line.amount, statementCurrency: line.currency }),
  };
}

const run = (checks: typeof CHECKS, sides: Sides, window: ReportWindow): Finding[] =>
  checks.filter(([, check]) => check(sides, window)).map(([kind]) => claimFinding(kind, sides));

const behind = (allowance: string): Finding => ({
  kind: 'chain_behind',
  claimId: '',
  payoutId: '',
  allowance,
});

/** Proven up to the window's end: trusted, and matched after it. */
const proven = ({ trusted, matchedAt }: ChainAllowance, { to }: ReportWindow): boolean =>
  trusted && matchedAt !== null && matchedAt > to;

export function compareChain({
  chain,
  ledger,
  lines,
  window,
}: ChainComparisonInput): ChainComparison {
  const linesByClaim = Map.groupBy(
    lines.filter((line) => line.at < window.to),
    (line) => claimKey(line.reference),
  );
  const chainById = new Map(chain.claims.map((claim) => [claim.claimId, claim]));
  const ledgerById = new Map(ledger.map((claim) => [claim.record.claimId, claim]));
  const sidesOf = (claimId: string): Sides => ({
    claimId,
    chain: chainById.get(claimId),
    ledger: ledgerById.get(claimId),
    lines: linesByClaim.get(claimId) ?? [],
  });
  const allowanceOf = (claimId: string): string =>
    chainById.get(claimId)?.allowance ??
    parseChainScope(ledgerById.get(claimId)?.record.scope ?? '') ??
    '';

  const unusable = new Set(
    chain.allowances.filter((a) => !proven(a, window)).map((a) => a.address),
  );
  const findings: Finding[] = [...unusable].map(behind);
  const unproven = new Set<string>();
  for (const claimId of new Set([...chainById.keys(), ...ledgerById.keys()])) {
    if (unusable.has(allowanceOf(claimId))) {
      unproven.add(claimId);
      continue;
    }
    // A claim of an allowance that is not tracked is one the chain does not show as ours.
    const sides = sidesOf(claimId);
    findings.push(...run(sides.chain ? CHECKS : UNKNOWN_CHECKS, sides, window));
  }
  const settleable = new Set(
    [...chainById.keys()].filter((claimId) => allAgree(sidesOf(claimId), window)),
  );
  return { findings, unproven, settleable };
}
