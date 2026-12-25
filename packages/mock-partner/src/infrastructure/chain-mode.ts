// Puts the chain mode of a partner together. Every key and address comes from the configuration.
import {
  systemClock,
  type Clock,
  type LandingLimits,
  type LandingRpc,
  type PrepareRpc,
  type RecordStore,
} from '@allowance-vault/client';
import { InMemoryRecordStore } from '@allowance-vault/client/testing';
import type { TransactionSigner } from '@solana/kit';
import { createClaimGate, type ClaimGate } from '../application/claim-gate.js';
import { createClaimWorker, type ClaimWorker } from '../application/claim-worker.js';
import type { FinalizedAccounts, PayoutEventSink, PayoutStore } from '../application/ports.js';
import type { PartnerChainTerms } from '../domain/claim-check.js';
import type { NewPayoutOutcome } from '../domain/payout.js';
import { createClaimSender } from './claim-sender.js';

const DEFAULT_INTERVAL_MS = 1_000;
const DEFAULT_MAX_WAIT_MS = 60_000;
const DEFAULT_MAX_PRIORITY_FEE_LAMPORTS = 10_000n;

/**
 * One partner process on one node. Its payouts live in memory, so a second process, or a restart on
 * a node that is behind, could accept a claim again that was already paid.
 */
export interface ChainModeConfig {
  /** `createClusterRpc` from the client package. */
  readonly rpc: LandingRpc & PrepareRpc;
  /** `createFinalizedAccounts`, on the same node. */
  readonly accounts: FinalizedAccounts;
  /** The partner's key on the route. It must own the settlement account. */
  readonly attester: TransactionSigner;
  readonly settlement: PartnerChainTerms['settlement'];
  readonly mints: PartnerChainTerms['mints'];
  /** Pays the fees; the attester when left out. */
  readonly feePayer?: TransactionSigner;
  readonly maxPriorityFeeLamports?: bigint;
  readonly clock?: Clock;
  /** In memory when left out: a lost record costs a fee, never money (ADR 0018). */
  readonly records?: RecordStore;
  readonly landingLimits?: LandingLimits;
  readonly intervalMs?: number;
  readonly maxWaitMs?: number;
  /** `context` is a payout id or a part of the partner. */
  readonly onError?: (context: string, error: unknown) => void;
}

export interface ChainModeDeps {
  readonly store: PayoutStore;
  readonly now: () => number;
  readonly outcome: NewPayoutOutcome;
  readonly events?: PayoutEventSink | undefined;
}

export interface ChainMode {
  readonly gate: ClaimGate;
  readonly worker: ClaimWorker;
}

function reportError(context: string, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(`mock partner: ${context}: ${reason}`);
}

export function createChainMode(config: ChainModeConfig, deps: ChainModeDeps): ChainMode {
  const { accounts, attester, settlement, mints } = config;
  const onError = config.onError ?? reportError;
  const clock = config.clock ?? systemClock;
  const sender = createClaimSender({
    rpc: config.rpc,
    records: config.records ?? new InMemoryRecordStore(),
    clock,
    feePayer: config.feePayer ?? attester,
    maxPriorityFeeLamports: config.maxPriorityFeeLamports ?? DEFAULT_MAX_PRIORITY_FEE_LAMPORTS,
    limits: config.landingLimits,
  });
  const terms = { attester: attester.address, settlement, mints };
  return {
    gate: createClaimGate({ accounts, terms, now: deps.now, onError }),
    worker: createClaimWorker({
      store: deps.store,
      accounts,
      sender,
      attester,
      outcome: deps.outcome,
      events: deps.events,
      clock,
      now: deps.now,
      intervalMs: config.intervalMs ?? DEFAULT_INTERVAL_MS,
      maxWaitMs: config.maxWaitMs ?? DEFAULT_MAX_WAIT_MS,
      onError,
    }),
  };
}
