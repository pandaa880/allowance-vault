// Every reason the reader stops has a name. None of them lets it skip and carry on.

/** The node's answer cannot be used: missing, malformed or contradictory. Never "nothing there". */
export class NodeAnswerError extends Error {
  override readonly name = 'NodeAnswerError';
}

/** The node does not list the transaction we read last, so what follows it may have a gap. */
export class CursorLostError extends Error {
  override readonly name = 'CursorLostError';
}

export type EventDecodeReason = 'unknown_event' | 'trailing_bytes' | 'undecodable';

/** An event of our program that this reader cannot read, such as one added by an upgrade. */
export class EventDecodeError extends Error {
  override readonly name = 'EventDecodeError';
  constructor(
    readonly reason: EventDecodeReason,
    options?: ErrorOptions,
  ) {
    super(`an event of the program cannot be read: ${reason}`, options);
  }
}

/** Finalized history does not change, so a second content under one key is never accepted. */
export class EventConflictError extends Error {
  override readonly name = 'EventConflictError';
}

export class NotTrackedError extends Error {
  override readonly name = 'NotTrackedError';
}

export type NodeRefusal =
  | 'wrong_genesis'
  | 'wrong_database'
  | 'history_missing'
  | 'transaction_too_recent'
  | 'no_old_transaction';

export class NodeRefusedError extends Error {
  override readonly name = 'NodeRefusedError';
  constructor(readonly reason: NodeRefusal) {
    super(`refusing to read the chain: ${reason}`);
  }
}

export type TrackRefusal =
  | 'missing_account'
  | 'foreign_owner'
  | 'not_an_allowance'
  | 'wrong_address'
  | 'unknown_mint';

export class TrackRefusedError extends Error {
  override readonly name = 'TrackRefusedError';
  constructor(readonly reason: TrackRefusal) {
    super(`refusing to track the account: ${reason}`);
  }
}
