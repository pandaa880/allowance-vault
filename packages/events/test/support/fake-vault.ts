// One allowance on the fake chain. Every action changes the accounts as the program would and
// emits the events it would, so that a complete history always agrees with the accounts.
import * as vault from '@allowance-vault/client';
import { address as toAddress, none, some, type Address } from '@solana/kit';
import { sampleEvents, wrapEvent, type SampleName } from './event-bytes.js';
import {
  PROGRAM,
  type FakeChain,
  type FakeInstruction,
  type FakeTransaction,
} from './fake-chain.js';
import { newAddress } from './ids.js';

export const SYSTEM_PROGRAM = toAddress('11111111111111111111111111111111');

interface ClaimModel {
  readonly address: Address;
  readonly amount: bigint;
  state: vault.ClaimState;
  closed: boolean;
}

const { ClaimState } = vault;

export class FakeVault {
  rulesVersion = 1n;
  trackedFunds = 0n;
  readonly claims: ClaimModel[] = [];

  private constructor(
    readonly chain: FakeChain,
    readonly sender: Address,
    readonly id: bigint,
    readonly mint: Address,
    readonly address: Address,
    readonly other: Address,
  ) {}

  static async open(chain: FakeChain, mint: Address = newAddress(), id = 1n): Promise<FakeVault> {
    const sender = newAddress();
    const at = await vault.findAllowanceAddress(sender, id);
    const world = new FakeVault(chain, sender, id, mint, at, newAddress());
    world.write();
    return world;
  }

  /** The self-call that emits `name`, with what the model holds now. */
  event(name: SampleName, number = 0n): FakeInstruction {
    const claim = this.claims[Number(number)];
    const samples = sampleEvents(this.address, this.other, {
      number,
      ...(claim !== undefined && { claim: claim.address, amount: claim.amount }),
      rulesVersion: this.rulesVersion,
      trackedFunds: this.trackedFunds,
    });
    return { programId: PROGRAM, data: wrapEvent(samples[name]) };
  }

  /** Writes the accounts and sends one transaction with these events, one instruction each. */
  emit(...groups: FakeInstruction[][]): FakeTransaction {
    this.write();
    return this.chain.send([this.address], groups);
  }

  create(): FakeTransaction {
    return this.emit([this.event('AllowanceCreated')]);
  }

  /** An event that changes nothing the sweep compares. */
  note(name: SampleName): FakeTransaction {
    return this.emit([this.event(name)]);
  }

  fund(amount: bigint): FakeTransaction {
    this.trackedFunds += amount;
    return this.emit([this.event('Funded')]);
  }

  withdraw(amount: bigint): FakeTransaction {
    this.trackedFunds -= amount;
    return this.emit([this.event('Withdrawn')]);
  }

  /** A rules change: the version goes up and the event carries it. */
  change(name: SampleName): FakeTransaction {
    this.rulesVersion += 1n;
    return this.emit([this.event(name)]);
  }

  private async addClaim(amount: bigint, state: vault.ClaimState): Promise<bigint> {
    const number = BigInt(this.claims.length);
    const claimAddress = await vault.findClaimAddress(this.address, number);
    this.claims.push({ address: claimAddress, amount, state, closed: false });
    return number;
  }

  /** Up to the threshold on a partner route: requested and approved in one instruction. */
  async request(amount: bigint): Promise<bigint> {
    const number = await this.addClaim(amount, ClaimState.Approved);
    this.emit([this.event('ClaimRequested', number), this.event('ClaimApproved', number)]);
    return number;
  }

  /** Above the threshold: waits for the guardian. */
  async requestGuarded(amount: bigint): Promise<bigint> {
    const number = await this.addClaim(amount, ClaimState.Requested);
    this.emit([this.event('ClaimRequested', number)]);
    return number;
  }

  /** Wallet route: requested and released in one instruction. */
  async requestWallet(amount: bigint): Promise<bigint> {
    const number = await this.addClaim(amount, ClaimState.Released);
    this.trackedFunds -= amount;
    this.emit([this.event('ClaimRequested', number), this.event('ClaimReleased', number)]);
    return number;
  }

  claim(number: bigint): ClaimModel {
    const claim = this.claims[Number(number)];
    if (claim === undefined) throw new Error(`no claim ${number}`);
    return claim;
  }

  private move(number: bigint, state: vault.ClaimState, name: SampleName): FakeTransaction {
    this.claim(number).state = state;
    return this.emit([this.event(name, number)]);
  }

  approve = (n: bigint) => this.move(n, ClaimState.Approved, 'ClaimApproved');
  reject = (n: bigint) => this.move(n, ClaimState.Rejected, 'ClaimRejected');
  cancel = (n: bigint) => this.move(n, ClaimState.Cancelled, 'ClaimCancelled');
  expire = (n: bigint) => this.move(n, ClaimState.Expired, 'ClaimExpired');
  confirm = (n: bigint) => this.move(n, ClaimState.PartnerConfirmed, 'PayoutConfirmed');

  /**
   * A receipt as the program really takes it: `confirm_payout` names the claim, not the allowance,
   * so a node does not list it under the allowance.
   */
  confirmAlone(number: bigint): FakeTransaction {
    this.claim(number).state = ClaimState.PartnerConfirmed;
    this.write();
    return this.chain.send([this.claim(number).address], [[this.event('PayoutConfirmed', number)]]);
  }
  fail = (n: bigint) => this.move(n, ClaimState.PayoutFailed, 'PayoutFailed');

  capture(number: bigint): FakeTransaction {
    this.trackedFunds -= this.claim(number).amount;
    return this.move(number, ClaimState.Released, 'ClaimReleased');
  }

  refund(number: bigint): FakeTransaction {
    this.trackedFunds += this.claim(number).amount;
    return this.move(number, ClaimState.Refunded, 'ClaimRefunded');
  }

  close(number: bigint): FakeTransaction {
    this.claim(number).closed = true;
    return this.emit([this.event('ClaimClosed', number)]);
  }

  /** The accounts as they are now. */
  write(): void {
    this.chain.accounts.set(this.address, { owner: PROGRAM, data: this.allowanceData() });
    this.claims.forEach((claim, index) => {
      if (claim.closed) this.chain.accounts.delete(claim.address);
      else this.chain.accounts.set(claim.address, this.claimAccount(claim, BigInt(index)));
    });
  }

  allowanceData(): Uint8Array {
    return new Uint8Array(
      vault.getAllowanceEncoder().encode({
        sender: this.sender,
        id: this.id,
        spender: some(this.other),
        guardian: none(),
        mint: this.mint,
        withdrawalWallet: this.sender,
        cap: 1_000n,
        threshold: 100n,
        paused: false,
        rulesVersion: this.rulesVersion,
        periodAnchor: 0n,
        periodLength: 100n,
        periodIndex: 0n,
        periodUsed: 0n,
        trackedFunds: this.trackedFunds,
        everFunded: true,
        nextRoute: 1,
        nextClaim: BigInt(this.claims.length),
        pendingClaim: none(),
        guardianLeaveAt: none(),
        queued: none(),
        undo: none(),
        bumps: { allowance: 255, vault: 255, rentReserve: 255 },
      }),
    );
  }

  private claimAccount(claim: ClaimModel, number: bigint) {
    const data = vault.getClaimEncoder().encode({
      allowance: this.address,
      number,
      route: this.other,
      requester: this.sender,
      amount: claim.amount,
      billerHash: new Uint8Array(32),
      periodIndex: 0n,
      rulesVersion: this.rulesVersion,
      state: claim.state,
      requestedAt: 1n,
      expiresAt: 2n,
      releasedAt: none(),
      receiptHash: none(),
      bump: 255,
    });
    return { owner: PROGRAM, data: new Uint8Array(data) };
  }
}
