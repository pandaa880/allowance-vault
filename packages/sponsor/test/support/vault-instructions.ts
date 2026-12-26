// One allowance with real keys, and the instructions people send about it.
import * as vault from '@allowance-vault/client';
import {
  AccountRole,
  address,
  generateKeyPairSigner,
  type AccountMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
} from '@solana/kit';

export const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
const program = vault.ALLOWANCE_VAULT_PROGRAM_ADDRESS;
const USDC = 1_000_000n;

/** As the browser writes it: instructions with accounts and data, signers as plain addresses. */
export type FullInstruction = Required<Pick<Instruction, 'programAddress' | 'data' | 'accounts'>>;

export async function createWorld() {
  const [sponsor, sender, family, guardian, mint, otherMint] = await Promise.all([
    generateKeyPairSigner(),
    generateKeyPairSigner(),
    generateKeyPairSigner(),
    generateKeyPairSigner(),
    generateKeyPairSigner(),
    generateKeyPairSigner(),
  ]);
  const allowance = await vault.findAllowanceAddress(sender.address, 1n);
  const eventAuthority = await vault.findEventAuthorityAddress();
  const familyAccount = await vault.findTokenAccountAddress(family.address, mint.address);
  const claim = await vault.findClaimAddress(allowance, 0n);
  const route = await vault.findRouteAddress(allowance, 0);
  const shared = { allowance, eventAuthority, program };

  return {
    sponsor,
    sender,
    family,
    guardian,
    mint: mint.address,
    mintSigner: mint,
    otherMint: otherMint.address,

    createAllowance: (
      periodLength = 600n,
      owner: TransactionSigner = sender,
      token: Address = mint.address,
    ) =>
      vault.getCreateAllowanceInstructionAsync({
        ...shared,
        sender: owner,
        mint: token,
        id: 1n,
        spender: family.address,
        guardian: guardian.address,
        withdrawalWallet: owner.address,
        cap: 400n * USDC,
        threshold: 100n * USDC,
        periodAnchor: 0n,
        periodLength,
        rentLamports: 10_000_000n,
      }),

    addRoute: async (number: number) =>
      vault.getAddInitialRouteInstructionAsync({
        ...shared,
        sender,
        destination: familyAccount,
        route: await vault.findRouteAddress(allowance, number),
        args: { kind: vault.RouteKind.Wallet, attester: null },
      }),

    fund: async (funder: TransactionSigner = sender) =>
      vault.getFundInstructionAsync({
        ...shared,
        funder,
        mint: mint.address,
        source: await vault.findTokenAccountAddress(funder.address, mint.address),
        amount: 100n * USDC,
      }),

    requestClaim: () =>
      vault.getRequestClaimInstructionAsync({
        ...shared,
        requester: family,
        route,
        claim,
        mint: mint.address,
        destination: familyAccount,
        number: 0n,
        amount: 50n * USDC,
        billerHash: new Uint8Array(32),
      }),

    approveClaim: () =>
      vault.getApproveClaimInstructionAsync({
        ...shared,
        guardian,
        route,
        claim,
        mint: mint.address,
        destination: familyAccount,
        amount: 50n * USDC,
        routeArg: route,
        billerHash: new Uint8Array(32),
      }),

    expireClaim: () => vault.getExpireClaimInstruction({ ...shared, claim }),

    captureClaim: () =>
      vault.getCaptureClaimInstructionAsync({
        ...shared,
        attester: sender,
        route,
        claim,
        mint: mint.address,
        destination: familyAccount,
        amount: 50n * USDC,
      }),

    pauseProgram: () =>
      vault.getSetProgramPauseInstructionAsync({
        eventAuthority,
        program,
        pauseAuthority: sender,
        seconds: 60n,
      }),

    openTokenAccount: async (
      payer: Address = sender.address,
      token: Address = mint.address,
    ): Promise<FullInstruction> => {
      const account = await vault.findTokenAccountAddress(family.address, token);
      const accounts: AccountMeta[] = [
        { address: payer, role: AccountRole.WRITABLE_SIGNER },
        { address: account, role: AccountRole.WRITABLE },
        { address: family.address, role: AccountRole.READONLY },
        { address: token, role: AccountRole.READONLY },
        { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
        { address: vault.TOKEN_PROGRAM_ADDRESS, role: AccountRole.READONLY },
      ];
      return {
        programAddress: vault.ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
        accounts,
        data: new Uint8Array([1]),
      };
    },
  };
}

export type World = Awaited<ReturnType<typeof createWorld>>;

/** The same instruction with one more account at the end. */
export const withAccount = (instruction: Instruction, account: AccountMeta): Instruction => ({
  ...instruction,
  accounts: [...(instruction.accounts ?? []), account],
});
