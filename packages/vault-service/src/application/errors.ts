// Errors we throw ourselves. Their messages are written here and hold no value of a setting, no
// payee and no foreign text, so the operator may read them.

export class SafeError extends Error {
  override readonly name: string = 'SafeError';
}

export class NodeBehindError extends SafeError {
  override readonly name = 'NodeBehindError';
  constructor() {
    super('the node is behind the stored events');
  }
}

export class LedgerUnavailableError extends SafeError {
  override readonly name = 'LedgerUnavailableError';
  constructor(kind: string) {
    super(`the ledger cannot be asked about the claim: ${kind}`);
  }
}

export class NotAChainScopeError extends SafeError {
  override readonly name = 'NotAChainScopeError';
  constructor() {
    super('not the scope of a claim on chain');
  }
}

export class IncompleteHistoryError extends SafeError {
  override readonly name = 'IncompleteHistoryError';
  constructor() {
    super('the history of the allowance is incomplete');
  }
}

export class NoRefundStoredError extends SafeError {
  override readonly name = 'NoRefundStoredError';
  constructor() {
    super('no refund is stored for the claim yet');
  }
}

/** `why` is a name of the program or of the landing, never what a node said. */
export class ExpireRefusedError extends SafeError {
  override readonly name = 'ExpireRefusedError';
  constructor(why: string) {
    super(`expire_claim was not accepted: ${why}`);
  }
}

export class WorkerStoppedError extends SafeError {
  override readonly name = 'WorkerStoppedError';
  constructor() {
    super('the payout worker stopped');
  }
}
