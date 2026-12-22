import type { ClaimFacts } from '@allowance-vault/ledger';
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

/** What each statement line says against the claim: amount, currency, unbooked reversal. */
function lineFindings(claim: ClaimFacts, lines: readonly StatementEntry[]): Finding[] {
  const { claimId, amount, currency } = claim.record;
  return lines.flatMap((line) => {
    const report = (kind: FindingKind): Finding =>
      finding(kind, claimId, line.payoutId, claim, line);
    const found: Finding[] = [];
    if (line.amount !== amount) found.push(report('amount_mismatch'));
    if (line.currency !== currency) found.push(report('currency_mismatch'));
    if (line.type === 'reversal' && !claim.refundedPayoutIds.includes(line.payoutId)) {
      found.push(report('reversal_not_booked'));
    }
    return found;
  });
}

/** Whether the money the partner moved is what the ledger thinks happened to the claim. */
function bookingFindings(claim: ClaimFacts, lines: readonly StatementEntry[]): Finding[] {
  const { claimId } = claim.record;
  const report =
    (kind: FindingKind) =>
    (payoutId: string): Finding =>
      finding(
        kind,
        claimId,
        payoutId,
        claim,
        lines.find((line) => line.payoutId === payoutId),
      );
  if (claim.status.state === 'failed') {
    const paid = lines.filter((line) => line.type === 'payout');
    return distinctIds(paid).map(report('paid_but_failed'));
  }
  return claim.payouts.length === 0 ? distinctIds(lines).map(report('not_booked')) : [];
}

/** A payout id other than the booked one, or two ids when none is booked. */
function extraPayouts(claim: ClaimFacts, lines: readonly StatementEntry[]): Finding[] {
  const ids = distinctIds(lines);
  const booked = new Set(claim.payouts.map((payout) => payout.payoutId));
  const extras = booked.size > 0 ? ids.filter((id) => !booked.has(id)) : ids.length > 1 ? ids : [];
  return extras.map((id) =>
    finding(
      'extra_payout',
      claim.record.claimId,
      id,
      claim,
      lines.find((line) => line.payoutId === id),
    ),
  );
}

function missingAtPartner(
  claim: ClaimFacts,
  lines: readonly StatementEntry[],
  window: ReportWindow,
): Finding[] {
  const listed = new Set(distinctIds(lines));
  return claim.payouts
    .filter((payout) => inWindow(payout.bookedAt, window) && !listed.has(payout.payoutId))
    .map((payout) =>
      finding('missing_at_partner', claim.record.claimId, payout.payoutId, claim, undefined),
    );
}

/** For a `paid` claim whose lines match: is it ready to settle, or still unverified? */
function paidFindings(claim: ClaimFacts, lines: readonly StatementEntry[]): Finding[] {
  if (claim.status.state !== 'paid') return [];
  const kind = claim.status.receiptVerified ? 'ready_to_settle' : 'unverified_receipt';
  return claim.payouts.flatMap((payout) => {
    const line = lines.find((l) => l.payoutId === payout.payoutId);
    return line ? [finding(kind, claim.record.claimId, payout.payoutId, claim, line)] : [];
  });
}

function claimFindings(
  claim: ClaimFacts,
  lines: readonly StatementEntry[],
  window: ReportWindow,
): Finding[] {
  const problems = [
    ...lineFindings(claim, lines),
    ...bookingFindings(claim, lines),
    ...extraPayouts(claim, lines),
    ...missingAtPartner(claim, lines, window),
  ];
  return problems.length > 0 ? problems : paidFindings(claim, lines);
}

/** Claims with a line in the window, or a payout booked in it. Others belong to another run. */
const isReported = (
  claim: ClaimFacts,
  lines: readonly StatementEntry[],
  window: ReportWindow,
): boolean =>
  lines.some((line) => line.at >= window.from) ||
  claim.payouts.some((payout) => inWindow(payout.bookedAt, window));

function countMatched(claims: readonly ClaimFacts[]): MatchedCounts {
  const states = claims.map((claim) => claim.status.state);
  const settled = states.filter((state) => state === 'settled').length;
  const reversed = states.filter((state) => state === 'reversed').length;
  const inProgress = states.filter(
    (state) => !['settled', 'reversed', 'paid', 'failed'].includes(state),
  ).length;
  return { settled, reversed, inProgress };
}

const sortKey = (f: Finding): string =>
  JSON.stringify([
    f.claimId,
    f.payoutId,
    f.kind,
    f.statementAmount?.toString() ?? '',
    f.statementCurrency ?? '',
  ]);

/** Drops repeats (a payout line and its reversal can say the same) and fixes the order. */
function ordered(findings: readonly Finding[]): Finding[] {
  const unique = new Map(findings.map((f) => [sortKey(f), f]));
  return [...unique].toSorted(([a], [b]) => compareText(a, b)).map(([, f]) => f);
}

/** Lines of claims the ledger never opened; only those inside the window are reported. */
const unknownClaimFindings = (lines: readonly StatementEntry[], window: ReportWindow): Finding[] =>
  lines
    .filter((line) => line.at >= window.from)
    .map((line) => finding('missing_in_ledger', line.reference, line.payoutId, undefined, line));

const lineKey = (line: StatementEntry): string =>
  JSON.stringify([
    line.reference,
    line.payoutId,
    line.type,
    line.at,
    line.amount.toString(),
    line.currency,
  ]);

/**
 * Compares the partner's statement with the ledger. Pure. `lines` may start before `window.from`
 * (the lookback): those match bookings but do not put a claim in the report by themselves.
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
  // Claim ids are uuids, which the ledger returns in lower case.
  const unmatched = Map.groupBy(sorted, (line) => line.reference.toLowerCase());
  const findings: Finding[] = [];
  const matched: ClaimFacts[] = [];
  for (const claim of claims) {
    const own = unmatched.get(claim.record.claimId) ?? [];
    unmatched.delete(claim.record.claimId);
    if (!isReported(claim, own, window)) continue;
    const found = claimFindings(claim, own, window);
    findings.push(...found);
    if (found.length === 0) matched.push(claim);
  }
  findings.push(...unknownClaimFindings([...unmatched.values()].flat(), window));
  const all = ordered(findings);
  return {
    window,
    clean: all.every((f) => f.kind === 'ready_to_settle'),
    findings: all,
    matched: countMatched(matched),
  };
}
