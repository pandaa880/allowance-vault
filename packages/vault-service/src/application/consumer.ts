// One pass over the tracked allowances: start what should be started. It moves no money and writes
// no ledger row; what was started is asked of the workflow and the ledger, never remembered, so a
// crash between reading and starting loses nothing and starts nothing twice.
import * as vault from '@allowance-vault/client';
import { decodeRoute } from '@allowance-vault/events/chain';
import { chainScope, ledgerClaimId } from '@allowance-vault/payout-workflow';
import { isSome, type Address } from '@solana/kit';
import { claimsOf, rulesVersionOf, type ClaimHistory } from '../domain/claim-history.js';
import { periodCap } from '../domain/period.js';
import {
  isFinished,
  startDecision,
  type Held,
  type HeldReason,
  type LedgerFacts,
  type RouteFacts,
  type StartFacts,
  type WorkflowState,
} from '../domain/start-decision.js';
import { LedgerUnavailableError, NodeBehindError } from './errors.js';
import { createFailureLog } from './failure-log.js';
import type { ConsumerDeps } from './ports.js';

/** Reasons that nothing later can undo, so the claim is not looked at again. */
const FOR_GOOD: ReadonlySet<HeldReason> = new Set([
  'finished',
  'wallet_route',
  'ended',
  'rules_changed',
]);

export interface Consumer {
  pass(signal?: AbortSignal): Promise<void>;
}

interface Memory {
  /** Claims and reasons already reported. */
  readonly reported: Set<string>;
  /** Only saves calls: losing it changes nothing. */
  readonly over: Set<Address>;
}

/** The program's partner routes, by name: a kind added later is not taken for one. */
const PARTNER_KINDS: ReadonlySet<vault.RouteKind> = new Set([
  vault.RouteKind.AdBankWire,
  vault.RouteKind.Rda,
  vault.RouteKind.Mtss,
]);

async function ledgerFacts(deps: ConsumerDeps, claim: ClaimHistory): Promise<LedgerFacts> {
  const claimId = ledgerClaimId(claim.address);
  const status = await deps.ledger.claimStatus(claimId);
  if (!status.ok && status.error.kind !== 'UnknownClaim') {
    throw new LedgerUnavailableError(status.error.kind);
  }
  const reserve = await deps.reserves.claimReserve(claimId);
  const scope = chainScope(claim.allowance, claim.periodIndex);
  const { authorized, unused } = await deps.ledger.periodSummary(scope);
  const found = status.ok ? status.value.status : null;
  const failure = found?.state === 'failed' ? found.reason : null;
  return { state: found?.state ?? null, failure, reserve, authorized, unused };
}

/**
 * The workflow is asked first, so that the ledger's answer is not older than a run that was over.
 * A run that another process starts in between is asked for once more.
 */
async function runFacts(
  deps: ConsumerDeps,
  claim: ClaimHistory,
): Promise<{ workflow: WorkflowState; ledger: LedgerFacts }> {
  const claimId = ledgerClaimId(claim.address);
  const before = await deps.workflows.state(claimId);
  const ledger = await ledgerFacts(deps, claim);
  const began = before === 'none' && ledger.state !== null && ledger.state !== 'requested';
  return { workflow: began ? await deps.workflows.state(claimId) : before, ledger };
}

async function routeFacts(
  deps: ConsumerDeps,
  claim: ClaimHistory,
  signal: AbortSignal | undefined,
): Promise<RouteFacts> {
  const minContextSlot = claim.releasedSlot ?? claim.approved?.slot ?? claim.requested.slot;
  const answer = await deps.rpc.getAccounts([claim.route], { minContextSlot }, signal);
  if (answer.slot < minContextSlot) throw new NodeBehindError();
  const account = answer.accounts[0];
  if (account === undefined || account === null) return { kind: 'missing' };
  const decoded = decodeRoute(account);
  if (!decoded.ok) return { kind: 'not_ours' };
  const { allowance, kind, attester, destination, active } = decoded.data;
  return {
    kind: 'route',
    allowance,
    partner: PARTNER_KINDS.has(kind),
    attester: isSome(attester) ? attester.value : null,
    destination,
    active,
  };
}

async function factsOf(
  deps: ConsumerDeps,
  claim: ClaimHistory,
  signal: AbortSignal | undefined,
): Promise<StartFacts> {
  const events = await deps.store.events(claim.allowance);
  // Read after the events, so that the trust is not older than what it is about.
  const tracked = (await deps.store.allowances()).find((a) => a.address === claim.allowance);
  return {
    claim,
    allowance: {
      trusted: tracked?.trusted ?? false,
      ageMs: tracked?.ageMs ?? null,
      rulesVersion: rulesVersionOf(events),
    },
    route: await routeFacts(deps, claim, signal),
    terms: deps.terms,
    details: await deps.details.find(claim.address, claim.billerHash),
    periodCap: periodCap(events, claim.periodIndex),
    ...(await runFacts(deps, claim)),
    nowMs: deps.now(),
  };
}

function hold(deps: ConsumerDeps, memory: Memory, claim: ClaimHistory, held: Held): void {
  const { kind, reason } = held;
  if (FOR_GOOD.has(reason)) memory.over.add(claim.address);
  const key = `${claim.address} ${reason}`;
  if (kind === 'ignore' || memory.reported.has(key)) return;
  memory.reported.add(key);
  deps.report({ kind: 'held', claim: claim.address, verdict: kind, reason });
}

async function consider(
  deps: ConsumerDeps,
  memory: Memory,
  claim: ClaimHistory,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (memory.over.has(claim.address)) return;
  // Most claims of an old allowance are long over, and the ledger alone says so.
  if (isFinished(claim, await ledgerFacts(deps, claim))) {
    memory.over.add(claim.address);
    return;
  }
  const decision = startDecision(await factsOf(deps, claim, signal));
  if (decision.kind !== 'start') return hold(deps, memory, claim, decision);
  if (signal?.aborted) return;
  if ((await deps.workflows.start(decision.input)) === 'started') {
    deps.report({ kind: 'started', claim: claim.address });
  }
}

export function createConsumer(deps: ConsumerDeps): Consumer {
  const memory: Memory = { reported: new Set(), over: new Set() };
  const failures = createFailureLog(deps.report);

  /** Runs one step for a subject. One that fails does not stop the others. */
  async function attempt(
    allowance: string,
    claim: string | null,
    signal: AbortSignal | undefined,
    work: () => Promise<void>,
  ): Promise<void> {
    try {
      await work();
      failures.succeeded('consumer', allowance, claim);
    } catch (error) {
      // What the stop itself broke off is no failure.
      if (!signal?.aborted) failures.failed('consumer', allowance, claim, error);
    }
  }

  async function visit(allowance: Address, signal?: AbortSignal): Promise<void> {
    for (const claim of claimsOf(await deps.store.events(allowance))) {
      if (signal?.aborted) return;
      await attempt(allowance, claim.address, signal, () => consider(deps, memory, claim, signal));
    }
  }

  return {
    async pass(signal) {
      for (const { address } of await deps.store.allowances()) {
        if (signal?.aborted) return;
        await attempt(address, null, signal, () => visit(address, signal));
      }
    },
  };
}
