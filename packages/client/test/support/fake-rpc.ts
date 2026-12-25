import type { Base64EncodedWireTransaction, Signature } from '@solana/kit';
import type {
  FinalizedHeight,
  LandingRpc,
  SendResult,
  SignatureLookup,
  SignatureStatus,
} from '../../src/landing/ports.js';

/**
 * A scriptable node. By default it accepts every send, has never heard of the signature and sits
 * at `height`; a test replaces the handlers it cares about.
 */
export class FakeRpc implements LandingRpc {
  height = 10n;
  readonly sends: Base64EncodedWireTransaction[] = [];
  readonly lookups: boolean[] = [];

  onSend: (sendNumber: number) => SendResult = () => ({ kind: 'sent' });
  onStatus: (searchHistory: boolean) => SignatureLookup = () => this.found(null);
  onHeight: () => FinalizedHeight = () => ({ slot: this.slot(), blockHeight: this.height });
  onFirstBlock: () => bigint = () => 0n;

  /** Slots run ahead of block heights, as skipped slots make them do. */
  slot(): bigint {
    return this.height + 1000n;
  }

  found(status: SignatureStatus | null, contextSlot: bigint = this.slot()): SignatureLookup {
    return { contextSlot, status };
  }

  async sendTransaction(wire: Base64EncodedWireTransaction): Promise<SendResult> {
    this.sends.push(wire);
    return this.onSend(this.sends.length);
  }

  async getSignatureStatus(
    _signature: Signature,
    options: { readonly searchHistory: boolean },
  ): Promise<SignatureLookup> {
    this.lookups.push(options.searchHistory);
    return this.onStatus(options.searchHistory);
  }

  async getFinalizedHeight(): Promise<FinalizedHeight> {
    return this.onHeight();
  }

  async getFirstAvailableBlock(): Promise<bigint> {
    return this.onFirstBlock();
  }
}

export const finalized = (error: unknown = null): SignatureStatus => ({
  slot: 1020n,
  confirmationStatus: 'finalized',
  error,
});

export const rpcDown = (): never => {
  throw new Error('fetch failed');
};
