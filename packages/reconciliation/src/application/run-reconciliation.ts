import type { ClaimFacts, LedgerReader, ScopedClaimsReader } from '@allowance-vault/ledger';
import { CHAIN_SCOPE_PATTERN, parseChainScope } from '@allowance-vault/payout-workflow';
import { isAddress } from '@solana/kit';
import { z } from 'zod';
import type { ChainFacts } from '../domain/chain.js';
import { claimKey } from '../domain/claim-key.js';
import { chainStateOf, compareChain, type ChainComparison } from '../domain/compare-chain.js';
import type { Holds } from '../domain/plan-actions.js';
import { ordered, reconcile } from '../domain/reconcile.js';
import type { Report, ReportWindow, StatementEntry } from '../domain/report.js';

/** How far before the window the statement is fetched: a line is older than its booking. */
export const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** How long ago a window must have ended: a payout just made may not be booked yet. */
export const DEFAULT_SAFETY_MARGIN_MS = 60_000;

/** With the chain: a capture, the INR and the booking all have to have had time to happen. */
export const DEFAULT_CHAIN_SAFETY_MARGIN_MS = 10 * 60_000;

/** The last millisecond a JS `Date` can hold. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/** Port: the partner's statement for `[from, to)`. Throws rather than return part of it. */
export interface StatementSource {
  statement(from: number, to: number): Promise<readonly StatementEntry[]>;
}

/** Port: what the chain says, from the stored events. Read last. */
export interface ChainSource {
  facts(): Promise<ChainFacts>;
}

export interface ChainDeps {
  readonly source: ChainSource;
  readonly ledger: ScopedClaimsReader;
}

export interface ReconciliationDeps {
  readonly source: StatementSource;
  readonly ledger: LedgerReader;
  /** Unix ms now. */
  readonly now: () => number;
  /** With it the chain is the third side (ADR 0019). */
  readonly chain?: ChainDeps | undefined;
}

export interface ReconciliationOptions {
  readonly lookbackMs?: number;
  readonly safetyMarginMs?: number;
}

export interface Reconciliation {
  readonly report: Report;
  /** Claims that may not be acted on, whatever their findings say. */
  readonly holds: Holds;
}

const unixMs = z.number().int().nonnegative().max(MAX_DATE_MS);
const request = z
  .object({ from: unixMs, to: unixMs, lookbackMs: unixMs, safetyMarginMs: unixMs })
  .refine((r) => r.from <= r.to, { message: 'from must not be after to' });

/** A claim reference the ledger can look up; anything else is by definition unknown to it. */
const claimId = z.guid();

/** Statement, then ledger, then chain: what one side shows, a later read can only confirm. */
async function readSides(
  { source, ledger, chain }: ReconciliationDeps,
  { from, to }: ReportWindow,
  lookbackMs: number,
) {
  // With the chain, claims of any age are compared, so the whole statement is needed.
  const since = chain ? 0 : Math.max(0, from - lookbackMs);
  // Statement first: a payout booked while we fetch is then already in the ledger read.
  const statement = await source.statement(since, to);
  const lines = statement.filter((line) => line.at < to);
  const references = lines.map((line) => claimKey(line.reference));
  const claims = await ledger.claimFacts({
    claimIds: [...new Set(references.filter((ref) => claimId.safeParse(ref).success))],
    bookedFrom: from,
    bookedTo: to,
  });
  if (!chain) return { lines, claims };
  const scoped = await chain.ledger.claimsByScope({ scopePattern: CHAIN_SCOPE_PATTERN });
  return { lines, claims, compared: { ledger: scoped, facts: await chain.source.facts() } };
}

/** Without the chain, no claim on it may settle: nothing has shown that the sides agree. */
function twoWayHolds(claims: readonly ClaimFacts[], lines: readonly StatementEntry[]): Holds {
  const addressed = new Set(
    lines.filter((line) => isAddress(line.reference)).map((line) => claimKey(line.reference)),
  );
  const onChain = claims
    .filter((claim) => parseChainScope(claim.record.scope) !== null)
    .map((claim) => claim.record.claimId);
  return {
    noSettle: new Set(onChain),
    // Without the address a reversal would not wait for the refund.
    noReversal: new Set(onChain.filter((id) => !addressed.has(id))),
  };
}

/** The chain's findings added to the report, and its address, amount and state to the others. */
function withChain(
  report: Report,
  holds: Holds,
  facts: ChainFacts,
  comparison: ChainComparison,
): Reconciliation {
  const known = new Map(facts.claims.map((claim) => [claim.claimId, claim]));
  const shown = new Map(
    comparison.findings.flatMap((f) => (f.chainState ? [[f.claimId, f.chainState]] : [])),
  );
  const findings = ordered([...report.findings, ...comparison.findings]).map((found) => {
    const claim = known.get(found.claimId);
    if (claim === undefined) return found;
    const chainState = shown.get(found.claimId) ?? chainStateOf(claim);
    return { ...found, claimAddress: claim.claimAddress, chainAmount: claim.amount, chainState };
  });
  const { settleable, unproven } = comparison;
  const onChain = [...holds.noSettle, ...known.keys()];
  const unaddressed = [...holds.noReversal].filter((id) => !known.has(id));
  return {
    report: {
      ...report,
      clean: findings.every((f) => f.kind === 'ready_to_settle'),
      findings,
      chain: { walletClaims: facts.walletClaims },
    },
    holds: {
      noSettle: new Set([...onChain.filter((id) => !settleable.has(id)), ...unproven]),
      noReversal: new Set([...unaddressed, ...unproven]),
    },
  };
}

/** Reads every side and compares them. Writes nothing. */
export async function gatherReconciliation(
  deps: ReconciliationDeps,
  window: ReportWindow,
  {
    lookbackMs = DEFAULT_LOOKBACK_MS,
    safetyMarginMs = deps.chain ? DEFAULT_CHAIN_SAFETY_MARGIN_MS : DEFAULT_SAFETY_MARGIN_MS,
  }: ReconciliationOptions = {},
): Promise<Reconciliation> {
  const { from, to } = request.parse({ ...window, lookbackMs, safetyMarginMs });
  if (to > deps.now() - safetyMarginMs) {
    throw new Error(`window is not closed: it must end ${safetyMarginMs} ms or more before now`);
  }
  const { lines, claims, compared } = await readSides(deps, { from, to }, lookbackMs);
  const report = reconcile(lines, claims, { from, to });
  const holds = twoWayHolds(claims, lines);
  if (!compared) return { report, holds };
  const comparison = compareChain({
    chain: compared.facts,
    ledger: compared.ledger,
    lines,
    window: { from, to },
  });
  return withChain(report, holds, compared.facts, comparison);
}

export async function runReconciliation(
  deps: ReconciliationDeps,
  window: ReportWindow,
  options: ReconciliationOptions = {},
): Promise<Report> {
  return (await gatherReconciliation(deps, window, options)).report;
}
