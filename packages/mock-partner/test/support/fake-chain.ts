// A node and the program's claim rules in memory. Transactions really are signed, sent and watched
// by `prepare` and `land`; only the execution is ours.
import * as vault from '@allowance-vault/client';
import {
  blockhash,
  containsBytes,
  getBase58Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  none,
  some,
  type Address,
  type Base64EncodedWireTransaction,
  type Signature,
} from '@solana/kit';
import type { FinalizedAccounts } from '../../src/application/ports.js';
import type { RawAccount } from '../../src/domain/vault-accounts.js';
import {
  AMOUNT,
  attester,
  claimAccounts,
  DETAILS,
  NOW_SECONDS,
  owned,
  SALT,
  SETTLEMENT,
  tokenAccount,
} from './claims.js';

export type Action = 'capture' | 'confirm' | 'fail' | 'refund';
type Level = 'processed' | 'confirmed' | 'finalized';

const ACTIONS = [
  ['capture', vault.CAPTURE_CLAIM_DISCRIMINATOR, 4],
  ['confirm', vault.CONFIRM_PAYOUT_DISCRIMINATOR, 3],
  ['fail', vault.FAIL_PAYOUT_DISCRIMINATOR, 3],
  ['refund', vault.REFUND_CLAIM_DISCRIMINATOR, 3],
] as const;

const { Approved, Released, PartnerConfirmed, PayoutFailed, Refunded } = vault.ClaimState;
const ALLOWED: Readonly<Record<Action, ReadonlyArray<vault.ClaimState>>> = {
  capture: [Approved],
  confirm: [Released],
  fail: [Released],
  refund: [Released, PayoutFailed, PartnerConfirmed],
};
const NEXT: Readonly<Record<Action, vault.ClaimState>> = {
  capture: Released,
  confirm: PartnerConfirmed,
  fail: PayoutFailed,
  refund: Refunded,
};

interface Held {
  state: vault.ClaimState;
  readonly number: bigint;
  readonly amount: bigint;
  readonly salt: Uint8Array;
  readonly details: string;
  closed: boolean;
}

interface Sent {
  readonly signature: Signature;
  readonly action: Action;
  readonly claim: Address;
}

export class FakeChain {
  readonly claims = new Map<Address, Held>();
  /** What the program executed, in order. */
  readonly executed: { action: Action; claim: Address }[] = [];
  /** Every transaction a node was given. */
  readonly sent: Sent[] = [];
  partnerBalance = 0n;
  vaultBalance = 600_000_000n;
  slot = 10n;
  paused = false;
  nowSeconds = NOW_SECONDS;
  /** How far a sent transaction gets; only `finalized` changes what a finalized read shows. */
  level: Level = 'finalized';
  /** Sent transactions wait here until `deliver`. */
  holdSends = false;
  /** The node takes the transaction, and its answer is lost. */
  loseSendAnswers = false;
  readonly failingReads = new Set<Address>();
  settlement: RawAccount | null = tokenAccount(attester.address);
  /** The oldest slot each read of accounts asked for. */
  readonly minSlots: (bigint | undefined)[] = [];

  private held: Sent[] = [];
  private readonly landed = new Map<Signature, { slot: bigint; level: Level }>();
  private blockhashes = 0;

  async addClaim(
    number = 0n,
    { amount = AMOUNT, salt = SALT, details = DETAILS } = {},
  ): Promise<Address> {
    const accounts = await claimAccounts({ number, salt, details });
    const address = accounts.claim.address;
    this.claims.set(address, { state: Approved, number, amount, salt, details, closed: false });
    return address;
  }

  claim(address: Address): Held {
    const found = this.claims.get(address);
    if (found === undefined) throw new Error('no such claim');
    return found;
  }

  setState(address: Address, state: vault.ClaimState): void {
    this.slot += 1n;
    this.claim(address).state = state;
  }

  count(action: Action, claim?: Address): number {
    return this.executed.filter(
      (done) => done.action === action && (claim === undefined || done.claim === claim),
    ).length;
  }

  /** Lands what was held, as far as `level` says. */
  deliver(): void {
    const waiting = this.held;
    this.held = [];
    for (const sent of waiting) this.execute(sent);
  }

  /** Brings transactions stuck below `finalized` there. */
  finalize(): void {
    this.level = 'finalized';
    this.deliver();
  }

  private allows(action: Action, claim: Address): boolean {
    const held = this.claims.get(claim);
    if (held === undefined || held.closed || !ALLOWED[action].includes(held.state)) return false;
    return action !== 'capture' || (!this.paused && this.nowSeconds < NOW_SECONDS + 86_400n);
  }

  private execute(sent: Sent): void {
    if (this.level !== 'finalized') {
      this.landed.set(sent.signature, { slot: this.slot, level: this.level });
      this.held.push(sent);
      return;
    }
    if (!this.allows(sent.action, sent.claim)) return;
    this.slot += 1n;
    const held = this.claim(sent.claim);
    held.state = NEXT[sent.action];
    const moved =
      sent.action === 'capture' ? held.amount : sent.action === 'refund' ? -held.amount : 0n;
    this.partnerBalance += moved;
    this.vaultBalance -= moved;
    this.executed.push({ action: sent.action, claim: sent.claim });
    this.landed.set(sent.signature, { slot: this.slot, level: 'finalized' });
  }

  private read(wire: Base64EncodedWireTransaction): { action: Action; claim: Address } {
    const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
    const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    if (message.version === 1) throw new Error('not expected');
    for (const instruction of message.instructions) {
      const program = message.staticAccounts[instruction.programAddressIndex];
      if (program !== vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS) continue;
      const found = ACTIONS.find(([, tag]) =>
        containsBytes(instruction.data ?? new Uint8Array(), tag, 0),
      );
      if (found === undefined) break;
      const [action, , position] = found;
      const claim = message.staticAccounts[instruction.accountIndices?.[position] ?? -1];
      if (claim === undefined) break;
      return { action, claim };
    }
    throw new Error('not a claim instruction');
  }

  readonly rpc: vault.LandingRpc & vault.PrepareRpc = {
    simulate: async (wire) => {
      const { action, claim } = this.read(wire);
      const error = this.allows(action, claim) ? null : { InstructionError: [2, { Custom: 6000 }] };
      return { unitsConsumed: 1_000n, error, logs: [] };
    },
    getRecentPriorityFees: async () => [],
    getLatestBlockhash: async () => {
      this.blockhashes += 1;
      const bytes = new Uint8Array(32);
      new DataView(bytes.buffer).setUint32(0, this.blockhashes);
      return {
        blockhash: blockhash(getBase58Decoder().decode(bytes)),
        lastValidBlockHeight: 1_000_000n,
        contextSlot: this.slot,
      };
    },
    sendTransaction: async (wire) => {
      const transaction = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
      const signature = getSignatureFromTransaction(transaction);
      if (!this.sent.some((known) => known.signature === signature)) {
        const sent = { signature, ...this.read(wire) };
        this.sent.push(sent);
        if (this.holdSends) this.held.push(sent);
        else this.execute(sent);
      }
      if (this.loseSendAnswers) throw new Error('the answer was lost');
      return { kind: 'sent' };
    },
    getSignatureStatus: async (signature) => {
      const found = this.landed.get(signature);
      const status = found
        ? { slot: found.slot, confirmationStatus: found.level, error: null }
        : null;
      return { contextSlot: this.slot, status };
    },
    getFinalizedHeight: async () => ({ slot: this.slot, blockHeight: 1n }),
    getFirstAvailableBlock: async () => 0n,
  };

  readonly accounts: FinalizedAccounts = {
    read: async (addresses, { minContextSlot }) => {
      this.minSlots.push(minContextSlot);
      if (addresses.some((address) => this.failingReads.has(address))) {
        throw new Error('the node gave no answer');
      }
      if (minContextSlot !== undefined && this.slot < minContextSlot) {
        throw new Error('the node is behind');
      }
      const found = await Promise.all(addresses.map((address) => this.account(address)));
      return { slot: this.slot, accounts: found };
    },
  };

  private async account(address: Address): Promise<RawAccount | null> {
    if (address === SETTLEMENT) return this.settlement;
    const held = this.claims.get(address);
    if (held !== undefined) {
      if (held.closed) return null;
      const built = await claimAccounts({
        number: held.number,
        salt: held.salt,
        details: held.details,
        claim: {
          state: held.state,
          amount: held.amount,
          releasedAt: held.state === Approved ? none() : some(NOW_SECONDS),
        },
      });
      return owned(built.claim.account.data);
    }
    const built = await claimAccounts();
    if (address === built.allowance.address) return built.allowance.account;
    return address === built.route.address ? built.route.account : null;
  }
}
