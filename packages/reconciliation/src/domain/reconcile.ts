import type { ClaimFacts } from '@allowance-vault/ledger';
import { isAddress } from '@solana/kit';
import { claimKey } from './claim-key.js';
import type {
  Finding,
  FindingKind,
  MatchedCounts,
  Report,
  ReportWindow,
  StatementEntry,
} from './report.js';

const inWindow = (time: number, { from, to }: ReportWindow): boolean => time >= from && time < to;

const distinctIds = (lines: readonly StatementEntry[]): string[] => [
  ...new Set(lines.map((line) => line.payoutId)),
];

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A finding about one payout of a claim, with the amounts both sides hold for it. */
function finding(
  kind: FindingKind,
  claimId: string,
  payoutId: string,
  claim?: ClaimFacts,
  line?: StatementEntry,
): Finding {
  return {
    kind,
    claimId,
    payoutId,
    ...(claim && { ledgerAmount: claim.record.amount, ledgerCurrency: claim.record.currency }),
    ...(line && { statementAmount: line.amount, statementCurrency: line.currency }),
  };
}

/** Findings about a known claim, quoting the first statement line of the payout if there is one. */
const about =
  (claim: ClaimFacts, lines: readonly StatementEntry[]) =>
  (kind: FindingKind, payoutId: string): Finding =>
    finding(
      kind,
      claim.record.claimId,
      payoutId,
      claim,
      lines.find((line) => line.payoutId === payoutId),
    );

const bookedIds = (claim: ClaimFacts): string[] => claim.payouts.map((payout) => payout.payoutId);

const allIds = (claim: ClaimFacts, lines: readonly StatementEntry[]): string[] => [
  ...new Set([...distinctIds(lines), ...bookedIds(claim)]),
];

const hasRefund = (claim: ClaimFacts, payoutId: string): boolean =>
  claim.refunds.some((refund) => refund.payoutId === payoutId);

const repeatKey = (line: StatementEntry): string => `${line.payoutId}|${line.type}`;

/** `(payoutId, type)` pairs the statement lists more than once, across all claims. */
function repeatedKeys(lines: readonly StatementEntry[]): ReadonlySet<string> {
  const groups = [...Map.groupBy(lines, repeatKey)];
  return new Set(groups.filter(([, group]) => group.length > 1).map(([key]) => key));
}

/** What each statement line says against the claim: repeat, amount, currency, unbooked reversal. */
function lineFindings(
  claim: ClaimFacts,
  lines: readonly StatementEntry[],
  repeated: ReadonlySet<string>,
): Finding[] {
  const { claimId, amount, currency } = claim.record;
  return lines.flatMap((line) => {
    const report = (kind: FindingKind): Finding =>
      finding(kind, claimId, line.payoutId, claim, line);
    const found: Finding[] = [];
    if (repeated.has(repeatKey(line))) found.push(report('duplicate_line'));
    if (line.amount !== amount) found.push(report('amount_mismatch'));
    if (line.currency !== currency) found.push(report('currency_mismatch'));
    if (line.type === 'reversal' && !hasRefund(claim, line.payoutId)) {
      const { reason } = line;
      found.push({ ...report('reversal_not_booked'), ...(reason && { reason }) });
    }
    return found;
  });
}

/** Whether the money the partner moved is what the ledger thinks happened to the claim. */
function bookingFindings(claim: ClaimFacts, lines: readonly StatementEntry[]): Finding[] {
  const report = about(claim, lines);
  // A reversal line shows a payment too: its payout line may be older than the lookback.
  if (claim.status.state === 'failed') {
    return distinctIds(lines).map((id) => report('paid_but_failed', id));
  }
  return claim.payouts.length === 0 ? distinctIds(lines).map((id) => report('not_booked', id)) : [];
}

/**
 * A claim is paid once. With one booking, any other id is extra; with two or more bookings, or two
 * ids and none booked, nothing says which is the real one, so each is reported.
 */
function extraPayouts(claim: ClaimFacts, lines: readonly StatementEntry[]): Finding[] {
  const ids = allIds(claim, lines);
  const booked = new Set(bookedIds(claim));
  const extras = booked.size === 1 ? ids.filter((id) => !booked.has(id)) : ids;
  const report = about(claim, lines);
  return ids.length > 1 ? extras.map((id) => report('extra_payout', id)) : [];
}

/** A booked payout needs its payout line; a reversal line alone does not show it was paid. */
function missingAtPartner(
  claim: ClaimFacts,
  lines: readonly StatementEntry[],
  window: ReportWindow,
): Finding[] {
  const listed = new Set(distinctIds(lines.filter((line) => line.type === 'payout')));
  const report = about(claim, lines);
  return claim.payouts
    .filter((payout) => inWindow(payout.bookedAt, window) && !listed.has(payout.payoutId))
    .map((payout) => report('missing_at_partner', payout.payoutId));
}

/** A status that its own refund postings contradict. */
function statusMismatches(claim: ClaimFacts, lines: readonly StatementEntry[]): Finding[] {
  const report = about(claim, lines);
  const { state } = claim.status;
  if (state === 'reversed' && claim.refunds.length === 0) {
    return allIds(claim, lines).map((id) => report('status_mismatch', id));
  }
  // Money comes back only to a claim that is reversed, or settled (post-settlement adjustment).
  if (state === 'reversed' || state === 'settled') return [];
  return claim.refunds.map((refund) => report('status_mismatch', refund.payoutId));
}

/**
 * A refund the partner's statement does not explain. Known limit: the statement starts `lookbackMs`
 * before the window, so a reversal older than that, refunded only inside the window, is reported
 * here although the partner did send it. Run with a longer lookback to check such a finding. The
 * payout line cannot tell the two apart: a reversal may come any time after it.
 */
function refundsWithoutReversal(
  claim: ClaimFacts,
  lines: readonly StatementEntry[],
  window: ReportWindow,
): Finding[] {
  const report = about(claim, lines);
  const reversedIds = new Set(distinctIds(lines.filter((line) => line.type === 'reversal')));
  return claim.refunds
    .filter((refund) => inWindow(refund.bookedAt, window) && !reversedIds.has(refund.payoutId))
    .map((refund) => report('refund_without_reversal', refund.payoutId));
}

/** For a `paid` claim with no problem found: is it ready to settle, or still unverified? */
function paidFindings(claim: ClaimFacts, lines: readonly StatementEntry[]): Finding[] {
  if (claim.status.state !== 'paid') return [];
  const kind = claim.status.receiptVerified ? 'ready_to_settle' : 'unverified_receipt';
  const listed = new Set(distinctIds(lines));
  const report = about(claim, lines);
  return bookedIds(claim)
    .filter((id) => listed.has(id))
    .map((id) => report(kind, id));
}

function claimFindings(
  claim: ClaimFacts,
  lines: readonly StatementEntry[],
  repeated: ReadonlySet<string>,
  window: ReportWindow,
): Finding[] {
  const problems = [
    ...lineFindings(claim, lines, repeated),
    ...bookingFindings(claim, lines),
    ...extraPayouts(claim, lines),
    ...missingAtPartner(claim, lines, window),
    ...statusMismatches(claim, lines),
    ...refundsWithoutReversal(claim, lines, window),
  ];
  return problems.length > 0 ? problems : paidFindings(claim, lines);
}

/** Claims with a line in the window, or a payout or refund booked in it. */
const isReported = (
  claim: ClaimFacts,
  lines: readonly StatementEntry[],
  window: ReportWindow,
): boolean =>
  lines.some((line) => line.at >= window.from) ||
  [...claim.payouts, ...claim.refunds].some((posting) => inWindow(posting.bookedAt, window));

/** Reported even from lookback lines alone: no other run is sure to have resolved these. */
const ALWAYS_REPORTED: ReadonlySet<FindingKind> = new Set([
  'not_booked',
  'paid_but_failed',
  'duplicate_line',
  'status_mismatch',
  'extra_payout',
  'reversal_not_booked',
]);

function countMatched(claims: readonly ClaimFacts[]): MatchedCounts {
  const inState = (state: string): number => claims.filter((c) => c.status.state === state).length;
  const inProgress = claims
    .filter((claim) => claim.status.state !== 'settled' && claim.status.state !== 'reversed')
    .map((claim) => claim.record.claimId)
    .toSorted(compareText);
  return { settled: inState('settled'), reversed: inState('reversed'), inProgress };
}

const sortKey = (f: Finding): string =>
  JSON.stringify([
    f.claimId,
    f.payoutId,
    f.kind,
    f.statementAmount?.toString() ?? '',
    f.statementCurrency ?? '',
    f.reason ?? '',
    f.allowance ?? '',
  ]);

/** Drops repeats (a payout line and its reversal can say the same) and fixes the order. */
export function ordered(findings: readonly Finding[]): Finding[] {
  const unique = new Map(findings.map((f) => [sortKey(f), f]));
  return [...unique].toSorted(([a], [b]) => compareText(a, b)).map(([, f]) => f);
}

/** With the claim's address on each finding, if a line names the claim by one. */
function addressed(findings: readonly Finding[], lines: readonly StatementEntry[]): Finding[] {
  const claimAddress = lines.find((line) => isAddress(line.reference))?.reference;
  return claimAddress === undefined
    ? [...findings]
    : findings.map((found) => ({ ...found, claimAddress }));
}

/** Lines of claims the ledger never opened, the lookback's included. */
function unknownClaimFindings(
  lines: readonly StatementEntry[],
  repeated: ReadonlySet<string>,
): Finding[] {
  return lines.flatMap((line) => {
    const claimId = isAddress(line.reference) ? claimKey(line.reference) : line.reference;
    const report = (kind: FindingKind): Finding =>
      finding(kind, claimId, line.payoutId, undefined, line);
    const missing = report('missing_in_ledger');
    const found = repeated.has(repeatKey(line)) ? [missing, report('duplicate_line')] : [missing];
    return addressed(found, [line]);
  });
}

const lineKey = (line: StatementEntry): string =>
  JSON.stringify([
    line.reference,
    line.payoutId,
    line.type,
    line.at,
    line.amount.toString(),
    line.currency,
    line.reason ?? '',
  ]);

/**
 * Compares the partner's statement with the ledger. Pure. `lines` may start before `window.from`
 * (the lookback): those match bookings, and are reported only when nothing has resolved them.
 * Known limit: a payout line's `at` is when the partner created the payout, not when it was paid,
 * so a payout pending longer than the lookback is seen on the statement by no run.
 */
export function reconcile(
  lines: readonly StatementEntry[],
  claims: readonly ClaimFacts[],
  window: ReportWindow,
): Report {
  // Ordered first, so the line a finding quotes does not depend on the statement's order.
  const sorted = lines
    .filter((line) => line.at < window.to)
    .toSorted((a, b) => compareText(lineKey(a), lineKey(b)));
  const repeated = repeatedKeys(sorted);
  const unmatched = Map.groupBy(sorted, (line) => claimKey(line.reference));
  const findings: Finding[] = [];
  const matched: ClaimFacts[] = [];
  for (const claim of claims) {
    const own = unmatched.get(claim.record.claimId) ?? [];
    unmatched.delete(claim.record.claimId);
    const found = addressed(claimFindings(claim, own, repeated, window), own);
    if (!isReported(claim, own, window)) {
      // With all the claim's other problems: a reversal reported alone would look safe to start.
      if (found.some((f) => ALWAYS_REPORTED.has(f.kind))) findings.push(...found);
      continue;
    }
    findings.push(...found);
    if (found.length === 0) matched.push(claim);
  }
  findings.push(...unknownClaimFindings([...unmatched.values()].flat(), repeated));
  const all = ordered(findings);
  return {
    window,
    clean: all.every((f) => f.kind === 'ready_to_settle'),
    findings: all,
    matched: countMatched(matched),
  };
}
