import {
  ALLOWANCE_VAULT_PROGRAM_ADDRESS,
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
} from '@allowance-vault/client';
import {
  AccountRole,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  type Address,
  type Instruction,
} from '@solana/kit';
import { beforeAll, describe, expect, it } from 'vitest';

import { judge } from '../src/domain/judge.js';
import { budget, wire } from './support/transactions.js';
import {
  createWorld,
  SYSTEM_PROGRAM,
  withAccount,
  type World,
} from './support/vault-instructions.js';

const MAX_FEE = 10_000n;
/** The most bytes the network carries in one transaction. */
const PACKET = 1232;

let world: World;
beforeAll(async () => {
  world = await createWorld();
});

const rules = () => ({
  sponsor: world.sponsor.address,
  mint: world.mint,
  maxPriorityFeeLamports: MAX_FEE,
});

const judged = async (instructions: ReadonlyArray<Instruction>, feePayer?: Address) => {
  const verdict = judge(await wire(feePayer ?? world.sponsor.address, instructions), rules());
  return verdict.ok ? 'ok' : verdict.reason;
};

const inBudget = (...instructions: Instruction[]) => [...budget(), ...instructions];

const honest = () => wire(world.sponsor.address, inBudget(world.expireClaim()));

const reason = (bytes: Uint8Array) => {
  const verdict = judge(bytes, rules());
  return verdict.ok ? 'ok' : verdict.reason;
};

/** Changes the honest message by hand, because the library refuses to build some attacks. */
async function withMessage(change: (message: Uint8Array) => Uint8Array) {
  const { messageBytes } = getTransactionDecoder().decode(await honest());
  return new Uint8Array([1, ...new Uint8Array(64), ...change(new Uint8Array(messageBytes))]);
}

const decoded = (bytes: Uint8Array) => {
  const message = getCompiledTransactionMessageDecoder().decode(bytes);
  if (message.version !== 0) throw new Error('the test needs a version 0 message');
  return message;
};

/** Where an account is after one more was put in at place 2. */
const shifted = (index: number) => (index > 1 ? index + 1 : index);

const encoded = (message: ReturnType<typeof decoded>) =>
  new Uint8Array(getCompiledTransactionMessageEncoder().encode(message));

describe('what the app sends', () => {
  it('sets up a whole allowance with four routes and money in one transaction', async () => {
    const setUp = inBudget(
      await world.openTokenAccount(),
      await world.createAllowance(),
      ...(await Promise.all([0, 1, 2, 3].map((number) => world.addRoute(number)))),
      await world.fund(),
    );
    expect(await judged(setUp)).toBe('ok');
    expect((await wire(world.sponsor.address, setUp)).length).toBeLessThanOrEqual(PACKET);
  });

  it('accepts a request by the family and an approval by the guardian', async () => {
    expect(await judged(inBudget(await world.requestClaim()))).toBe('ok');
    expect(await judged(inBudget(await world.approveClaim()))).toBe('ok');
  });

  it('accepts a step that anyone may run, signed by nobody else', async () => {
    expect(await judged(inBudget(world.expireClaim()))).toBe('ok');
  });
});

describe('attack: make the sponsor pay for more than the fee', () => {
  it('refuses the sponsor as the sender, the funder or the payer of a token account', async () => {
    const attacks = [
      await world.createAllowance(undefined, world.sponsor),
      await world.fund(world.sponsor),
      await world.openTokenAccount(world.sponsor.address),
    ];
    for (const attack of attacks) {
      expect(await judged(inBudget(attack))).toBe('sponsor_in_instruction');
    }
  });

  it('refuses the sponsor as an extra account, even read-only', async () => {
    const extra = { address: world.sponsor.address, role: AccountRole.READONLY };
    const attack = withAccount(world.expireClaim(), extra);
    expect(await judged(inBudget(attack))).toBe('sponsor_in_instruction');
  });

  it('refuses the sponsor as the program', async () => {
    const attack = await withMessage((bytes) => {
      const message = decoded(bytes);
      const instructions = message.instructions.map((one) => ({ ...one, programAddressIndex: 0 }));
      return encoded({ ...message, instructions });
    });
    expect(reason(attack)).toBe('sponsor_in_instruction');
  });

  it('refuses a fee above the cap, counting the limit and the price together', async () => {
    const step = world.expireClaim();
    expect(await judged([...budget(1_000_000, 10_000n), step])).toBe('ok');
    expect(await judged([...budget(1_000_000, 10_001n), step])).toBe('fee_too_high');
    // The runtime rounds a part of a lamport up.
    expect(await judged([...budget(1, 10_000_000_001n), step])).toBe('fee_too_high');
    expect(await judged([...budget(0xffff_ffff, 2n ** 64n - 1n), step])).toBe('fee_too_high');
  });

  it('refuses a missing, doubled or unknown compute-budget instruction', async () => {
    const [limit, price] = budget();
    const step = world.expireClaim();
    const loadedAccounts = {
      programAddress: COMPUTE_BUDGET_PROGRAM_ADDRESS,
      data: new Uint8Array([4, 0, 0, 1, 0]),
    };
    const longPrice = { ...price, data: new Uint8Array([3, 1, 0, 0, 0, 0, 0, 0, 0, 0]) };
    const withAccounts = withAccount(limit, {
      address: world.otherMint,
      role: AccountRole.READONLY,
    });
    const longLimit = { ...limit, data: new Uint8Array([2, 1, 0, 0, 0, 0]) };
    const attacks = [
      [step],
      [limit, step],
      [price, step],
      [limit, limit, price, step],
      [limit, price, price, step],
      [limit, price, loadedAccounts, step],
      [longLimit, price, step],
      [limit, longPrice, step],
      [withAccounts, price, step],
    ];
    for (const attack of attacks) expect(await judged(attack)).toBe('fee_too_high');
  });

  it('refuses another fee payer', async () => {
    const attack = inBudget(world.expireClaim());
    expect(await judged(attack, world.guardian.address)).toBe('not_the_fee_payer');
  });
});

describe('attack: use the sponsor for something else', () => {
  it('refuses the System, Token and any other program', async () => {
    const programs = [SYSTEM_PROGRAM, TOKEN_PROGRAM_ADDRESS, world.otherMint];
    for (const programAddress of programs) {
      const attack = { programAddress, data: new Uint8Array([2, 0, 0, 0]) };
      expect(await judged(inBudget(world.expireClaim(), attack))).toBe('program_not_allowed');
    }
  });

  it('refuses the instructions of the partner and of whoever pauses the program', async () => {
    const attacks = [await world.captureClaim(), await world.pauseProgram()];
    for (const attack of attacks) {
      expect(await judged(inBudget(attack))).toBe('instruction_not_allowed');
    }
  });

  it('refuses an unknown instruction of our program, and one without data', async () => {
    const programAddress = ALLOWANCE_VAULT_PROGRAM_ADDRESS;
    for (const data of [new Uint8Array(8), new Uint8Array(), new Uint8Array([1])]) {
      expect(await judged(inBudget({ programAddress, accounts: [], data }))).toBe(
        'instruction_not_allowed',
      );
    }
  });

  it('refuses one account too many and one too few', async () => {
    const step = world.expireClaim();
    const extra = { address: world.otherMint, role: AccountRole.WRITABLE };
    const short = { ...step, accounts: step.accounts.slice(0, -1) };
    for (const attack of [withAccount(step, extra), short]) {
      expect(await judged(inBudget(attack))).toBe('instruction_not_allowed');
    }
  });

  it('refuses an allowance or a token account for another token', async () => {
    const allowance = await world.createAllowance(undefined, world.sender, world.otherMint);
    expect(await judged(inBudget(allowance))).toBe('wrong_mint');
    const account = await world.openTokenAccount(world.sender.address, world.otherMint);
    expect(await judged(inBudget(account))).toBe('instruction_not_allowed');
  });

  it('refuses an instruction that names another token', async () => {
    const fund = await world.fund();
    const accounts = fund.accounts.map((account) =>
      account.address === world.mint ? { ...account, address: world.otherMint } : account,
    );
    expect(await judged(inBudget({ ...fund, accounts }))).toBe('wrong_mint');
  });

  it('refuses extra bytes behind the arguments: they would be published at our cost', async () => {
    for (const step of [world.expireClaim(), await world.createAllowance()]) {
      const attack = { ...step, data: new Uint8Array([...step.data, 7]) };
      expect(await judged(inBudget(attack))).toBe('instruction_not_allowed');
    }
  });

  it('refuses every other form of opening a token account', async () => {
    const open = await world.openTokenAccount();
    const other = { address: world.otherMint, role: AccountRole.READONLY };
    const attacks = [
      { ...open, data: new Uint8Array([0]) },
      { ...open, data: new Uint8Array([2]) },
      { ...open, data: new Uint8Array() },
      { ...open, data: new Uint8Array([1, 0]) },
      { ...open, accounts: open.accounts.with(4, other) },
      { ...open, accounts: open.accounts.with(5, other) },
      withAccount(open, other),
      { ...open, accounts: open.accounts.slice(0, -1) },
    ];
    for (const attack of attacks) {
      expect(await judged(inBudget(attack))).toBe('instruction_not_allowed');
    }
  });

  it('refuses to open token accounts and nothing more, or more than one', async () => {
    const open = await world.openTokenAccount();
    expect(await judged(inBudget(open))).toBe('nothing_to_do');
    expect(await judged(inBudget(open, open, world.expireClaim()))).toBe('too_many_token_accounts');
    expect(await judged(budget())).toBe('nothing_to_do');
  });

  it('refuses more instructions than setting up an allowance needs', async () => {
    const steps = Array.from({ length: 8 }, () => world.expireClaim());
    expect(await judged(inBudget(...steps.slice(1)))).toBe('ok');
    expect(await judged(inBudget(...steps))).toBe('too_many_instructions');
  });
});

describe('attack: signatures', () => {
  it('refuses a signer that no instruction needs', async () => {
    const step = world.expireClaim();
    const [first, ...others] = step.accounts;
    const signing = { ...first, role: AccountRole.WRITABLE_SIGNER };
    const attack = { ...step, accounts: [signing, ...others] };
    expect(await judged(inBudget(attack))).toBe('wrong_signers');
  });

  it('refuses a role that is named but does not have to sign', async () => {
    const fund = await world.fund();
    const accounts = fund.accounts.map(({ address: account, role }) => ({
      address: account,
      role: account === world.sender.address ? AccountRole.READONLY : role,
    }));
    expect(await judged(inBudget({ ...fund, accounts }))).toBe('wrong_signers');
  });

  it('refuses two people in one transaction', async () => {
    const both = inBudget(await world.requestClaim(), await world.approveClaim());
    expect(await judged(both)).toBe('wrong_signers');
  });
});

describe('attack: bytes that say something else than they seem to', () => {
  it('reads its own honest bytes, also when rebuilt by hand', async () => {
    expect(reason(await honest())).toBe('ok');
    expect(reason(await withMessage((message) => message))).toBe('ok');
  });

  it('refuses nothing, noise, a cut end and bytes after the end', async () => {
    const bytes = await honest();
    const attacks = [
      new Uint8Array(),
      new Uint8Array(200).fill(7),
      bytes.slice(0, -1),
      new Uint8Array([...bytes, 0]),
    ];
    for (const attack of attacks) expect(reason(attack)).toBe('unreadable');
  });

  it('refuses the old format and unknown versions', async () => {
    const legacy = await withMessage((message) => message.slice(1, -1));
    const versions = await Promise.all(
      [0x81, 0x82, 0xff].map((version) => withMessage((message) => message.with(0, version))),
    );
    for (const attack of [legacy, ...versions]) expect(reason(attack)).toBe('unreadable');
  });

  it('refuses a lookup table', async () => {
    const table = {
      lookupTableAddress: world.otherMint,
      writableIndexes: [0],
      readonlyIndexes: [],
    };
    const attack = await withMessage((bytes) =>
      encoded({ ...decoded(bytes), addressTableLookups: [table] }),
    );
    expect(reason(attack)).toBe('unreadable');
  });

  it('refuses a length written in a longer way', async () => {
    const bytes = await honest();
    // 1 as one byte becomes 1 as two bytes: 0x81 0x00.
    expect(reason(new Uint8Array([0x81, 0x00, ...bytes.slice(1)]))).toBe('unreadable');
  });

  it('refuses a transaction the network would not carry', async () => {
    const attack = await withMessage((message) => new Uint8Array([...message, ...message, 0]));
    expect(reason(attack)).toBe('unreadable');
    const large = { ...world.expireClaim(), data: new Uint8Array(1200) };
    expect(await judged(inBudget(large))).toBe('unreadable');
  });

  it('refuses an address listed twice, so one person cannot sign and cost twice', async () => {
    const step = await world.requestClaim();
    const { messageBytes } = getTransactionDecoder().decode(
      await wire(world.sponsor.address, inBudget(step)),
    );
    const message = decoded(new Uint8Array(messageBytes));
    const [sponsor, family, ...others] = message.staticAccounts;
    if (!sponsor || !family) throw new Error('the test needs two signers');
    const twice = encoded({
      ...message,
      header: { ...message.header, numSignerAccounts: 3 },
      staticAccounts: [sponsor, family, family, ...others],
      instructions: message.instructions.map(({ accountIndices = [], ...one }) => ({
        ...one,
        programAddressIndex: shifted(one.programAddressIndex),
        accountIndices: accountIndices.map(shifted),
      })),
    });
    expect(reason(new Uint8Array([3, ...new Uint8Array(3 * 64), ...twice]))).toBe('unreadable');
  });

  it('refuses an account listed again without a use', async () => {
    const attack = await withMessage((bytes) => {
      const message = decoded(bytes);
      const { header, staticAccounts } = message;
      const numReadonlyNonSignerAccounts = header.numReadonlyNonSignerAccounts + 1;
      return encoded({
        ...message,
        header: { ...header, numReadonlyNonSignerAccounts },
        staticAccounts: [...staticAccounts, ...staticAccounts.slice(-1)],
      });
    });
    expect(reason(attack)).toBe('unreadable');
  });

  it('refuses an account that no instruction uses', async () => {
    const attack = await withMessage((bytes) => {
      const message = decoded(bytes);
      const { header, staticAccounts } = message;
      const numReadonlyNonSignerAccounts = header.numReadonlyNonSignerAccounts + 1;
      return encoded({
        ...message,
        header: { ...header, numReadonlyNonSignerAccounts },
        staticAccounts: [...staticAccounts, world.otherMint],
      });
    });
    expect(reason(attack)).toBe('unused_account');
  });
});
