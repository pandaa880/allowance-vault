// Reading the chain (ADR 0018, part A). Its own entry point, so that importers of the event source
// do not load Postgres and the Solana client.
export { decodeRoute, type Decoded } from './application/accounts.js';
export { catchUp } from './application/catch-up.js';
export { checkNode, OLD_TRANSACTION_MIN_AGE_SLOTS } from './application/cluster.js';
export type * from './application/ports.js';
export * from './application/read-chain.js';
export { sweep, type SweepResult } from './application/sweep.js';
export { track } from './application/track.js';
export {
  decodeEvents,
  type ChainEvent,
  type ChainEventBody,
  type ChainTransaction,
  type EventKey,
  type EventName,
} from './domain/chain-events.js';
export {
  claimsOf,
  endingOf,
  PARTNER_KINDS,
  rulesVersionOf,
  type Approval,
  type ClaimEnding,
  type ClaimHistory,
} from './domain/claim-history.js';
export { claimState } from './domain/claim-state.js';
export { compareWithChain, type ChainAccounts, type Difference } from './domain/compare.js';
export * from './domain/errors.js';
export { migrateChain } from './infrastructure/pg/migrate.js';
export { PgEventStore, type DbClient, type DbPool } from './infrastructure/pg/pg-event-store.js';
export {
  createChainRpc,
  type ChainApi,
  type ChainRpcOptions,
} from './infrastructure/rpc/chain-rpc.js';
export { readerClock } from './infrastructure/system-clock.js';
