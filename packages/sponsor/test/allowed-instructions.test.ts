// The table against the program's own description, so a new instruction forces a decision.
import { readFile } from 'node:fs/promises';

import { AllowanceVaultInstruction } from '@allowance-vault/client';
import { describe, expect, it } from 'vitest';

import { ALLOWED } from '../src/domain/vault-instructions.js';

const IDL = new URL('../../client/idl/allowance_vault.json', import.meta.url);

/** The partner's instructions, and those of whoever runs the program. */
const REFUSED = [
  'CaptureClaim',
  'ConfirmPayout',
  'CreateConfig',
  'FailPayout',
  'LiftProgramPause',
  'RefundClaim',
  'SetProgramPause',
];

interface Idl {
  readonly instructions: ReadonlyArray<{
    readonly name: string;
    readonly accounts: ReadonlyArray<{ readonly name: string; readonly signer?: boolean }>;
  }>;
}

const camel = (name: string) => name.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());
const pascal = (name: string) => camel(`_${name}`);

const signersInProgram = async () => {
  const idl: Idl = JSON.parse(await readFile(IDL, 'utf8'));
  return new Map(
    idl.instructions.map(({ name, accounts }) => [
      pascal(name),
      accounts.filter(({ signer }) => signer).map((account) => camel(account.name)),
    ]),
  );
};

describe('the allowed instructions', () => {
  it('name exactly the account that signs in the program', async () => {
    const program = await signersInProgram();
    for (const [type, { signer }] of ALLOWED) {
      const name = AllowanceVaultInstruction[type];
      const expected = signer === undefined ? [] : [signer];
      expect({ name, signers: program.get(name) }).toEqual({ name, signers: expected });
    }
  });

  it('are all of the program’s, except the ones refused on purpose', async () => {
    const program = await signersInProgram();
    const allowed = [...ALLOWED.keys()].map((type) => AllowanceVaultInstruction[type]);
    expect([...allowed, ...REFUSED].toSorted()).toEqual([...program.keys()].toSorted());
  });
});
