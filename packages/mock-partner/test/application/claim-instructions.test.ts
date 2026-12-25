import * as vault from '@allowance-vault/client';
import { assertIsInstructionWithAccounts, assertIsInstructionWithData } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { claimInstruction } from '../../src/application/claim-instructions.js';
import type { AcceptedClaim } from '../../src/domain/claim-check.js';
import { AMOUNT, attester, claimAccounts, MINT, SETTLEMENT } from '../support/claims.js';

const accounts = await claimAccounts();
const target: AcceptedClaim = {
  claim: accounts.claim.address,
  allowance: accounts.allowance.address,
  route: accounts.route.address,
  mint: MINT,
  destination: SETTLEMENT,
  amount: AMOUNT,
};
const vaultAccount = await vault.findVaultAddress(target.allowance);
const eventAuthority = await vault.findEventAuthorityAddress();

/** The instruction, narrowed to one with the accounts and data that the parsers need. */
async function built(step: Parameters<typeof claimInstruction>[0]) {
  const instruction = await claimInstruction(step, target, 'po_1', attester);
  assertIsInstructionWithAccounts(instruction);
  assertIsInstructionWithData(instruction);
  return instruction;
}

const addressesOf = (instruction: { accounts: readonly { address: string }[] }): string[] =>
  instruction.accounts.map((account) => account.address);

/** What every one of them names, signed by the attester, for our program. */
const common = {
  attester: attester.address,
  allowance: target.allowance,
  route: target.route,
  claim: target.claim,
};

describe('the instructions the partner signs', () => {
  it('capture: the claim`s amount, from the vault to the settlement account', async () => {
    const instruction = await built('capture');
    const { accounts: named, data } = vault.parseCaptureClaimInstruction(instruction);

    expect(instruction.programAddress).toBe(vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS);
    expect(data.amount).toBe(AMOUNT);
    expect(named).toMatchObject({
      attester: { address: common.attester },
      allowance: { address: common.allowance },
      route: { address: common.route },
      claim: { address: common.claim },
      mint: { address: MINT },
      destination: { address: SETTLEMENT },
      vault: { address: vaultAccount },
      eventAuthority: { address: eventAuthority },
    });
  });

  it('confirm: a receipt of the claim and the payout', async () => {
    const instruction = await built('confirm');
    const { accounts: named, data } = vault.parseConfirmPayoutInstruction(instruction);
    const receipt = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`allowance-vault:receipt:v1\0${target.claim}\0po_1`),
    );

    expect(Buffer.from(data.receiptHash)).toEqual(Buffer.from(receipt));
    expect(named.attester.address).toBe(common.attester);
    expect(named.claim.address).toBe(common.claim);
    expect(named.route.address).toBe(common.route);
    expect(named.allowance.address).toBe(common.allowance);
    expect(addressesOf(instruction)).not.toContain(SETTLEMENT);
  });

  it('fail_payout: the reason, and no token account', async () => {
    const instruction = await built('fail_payout');
    const { accounts: named, data } = vault.parseFailPayoutInstruction(instruction);

    expect(data.reason).toBe(1);
    expect(named.attester.address).toBe(common.attester);
    expect(named.claim.address).toBe(common.claim);
    expect(addressesOf(instruction)).not.toContain(SETTLEMENT);
  });

  it('refund: out of the settlement account, back into the vault', async () => {
    const instruction = await built('refund');
    const { accounts: named } = vault.parseRefundClaimInstruction(instruction);

    expect(named).toMatchObject({
      attester: { address: common.attester },
      allowance: { address: common.allowance },
      route: { address: common.route },
      claim: { address: common.claim },
      mint: { address: MINT },
      source: { address: SETTLEMENT },
      vault: { address: vaultAccount },
    });
  });
});
