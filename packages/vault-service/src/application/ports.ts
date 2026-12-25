// What the service needs from outside its own rules.
import type { ChainEvent, ChainRpc, TrackedAllowance } from '@allowance-vault/events/chain';
import type { ClaimReserveReader, Ledger } from '@allowance-vault/ledger';
import type { PayoutWorkflowInput } from '@allowance-vault/payout-workflow';
import type { Address, ReadonlyUint8Array } from '@solana/kit';
import type { HeldReason, PartnerTerms, WorkflowState } from '../domain/start-decision.js';

export interface StoredDetails {
  /** Personal data, as is the salt: they go to the partner and nowhere else. */
  readonly details: string;
  readonly saltHex: string;
  /** The rate the family confirmed, paise per USDC. */
  readonly confirmedRate: string;
}

export interface NewDetails {
  readonly claimAddress: string;
  readonly details: string;
  readonly salt: ReadonlyUint8Array;
  readonly confirmedRate: string;
}

export interface DetailsStore {
  /** `same` for a row already there. Another rate for the same key is refused. */
  put(details: NewDetails): Promise<'stored' | 'same'>;
  find(claimAddress: string, billerHash: ReadonlyUint8Array): Promise<StoredDetails | null>;
}

export interface AllowanceEvents {
  allowances(): Promise<TrackedAllowance[]>;
  events(allowance: Address): Promise<ChainEvent[]>;
}

export interface ClaimEventsSource {
  allowances(): Promise<TrackedAllowance[]>;
  claimEvents(claim: Address): Promise<ChainEvent[]>;
}

export interface PayoutWorkflows {
  state(claimId: string): Promise<WorkflowState>;
  /** `already` if the claim was started before, however that run ended. */
  start(input: PayoutWorkflowInput): Promise<'started' | 'already'>;
}

export type ServiceReport =
  | { readonly kind: 'started'; readonly claim: string }
  | {
      readonly kind: 'held';
      readonly claim: string;
      readonly verdict: 'wait' | 'needs_person';
      readonly reason: HeldReason;
    }
  | {
      readonly kind: 'failed';
      readonly part: 'consumer' | 'expirer' | 'shutdown';
      readonly allowance: string | null;
      readonly claim: string | null;
      readonly error: unknown;
    };

export type Report = (report: ServiceReport) => void;

export interface ConsumerDeps {
  readonly store: AllowanceEvents;
  readonly rpc: Pick<ChainRpc, 'getAccounts'>;
  readonly details: Pick<DetailsStore, 'find'>;
  readonly ledger: Pick<Ledger, 'claimStatus' | 'periodSummary'>;
  readonly reserves: ClaimReserveReader;
  readonly workflows: PayoutWorkflows;
  readonly terms: PartnerTerms;
  /** Unix ms. */
  readonly now: () => number;
  readonly report: Report;
}
