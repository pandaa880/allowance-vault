import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { generateClient, IDL_PATH, PACKAGE_DIR } from '../scripts/generate-client.js';

const COMMITTED = join(PACKAGE_DIR, 'src/generated');
let temporary: string;

beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), 'vault-client-'));
  await generateClient(join(temporary, 'generated'));
});

afterAll(async () => {
  await rm(temporary, { recursive: true, force: true });
});

async function contents(folder: string): Promise<Record<string, string>> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  const pairs = files.map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    return [relative(folder, path), await readFile(path, 'utf8')] as const;
  });
  return Object.fromEntries(await Promise.all(pairs));
}

describe('the committed client', () => {
  it('is exactly what the committed IDL generates (else run `generate`)', async () => {
    const [fresh, committed] = await Promise.all([
      contents(join(temporary, 'generated')),
      contents(COMMITTED),
    ]);

    expect(Object.keys(fresh).length).toBeGreaterThan(0);
    expect(committed).toEqual(fresh);
  });
});

describe('the program', () => {
  it('names the allowance in every instruction about one, so its history is complete', async () => {
    const { instructions } = z
      .object({
        instructions: z.array(
          z.object({
            name: z.string(),
            accounts: z.array(z.object({ name: z.string(), optional: z.boolean().default(false) })),
          }),
        ),
      })
      .parse(JSON.parse(await readFile(IDL_PATH, 'utf8')));
    const without = instructions
      .filter(
        ({ accounts }) => !accounts.some(({ name, optional }) => name === 'allowance' && !optional),
      )
      .map(({ name }) => name);

    // These are about the program, not about an allowance.
    expect(without.toSorted()).toEqual([
      'create_config',
      'lift_program_pause',
      'set_program_pause',
    ]);
  });
});
