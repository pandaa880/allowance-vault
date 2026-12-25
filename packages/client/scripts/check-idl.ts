// Fails if the committed IDL differs from the one of a local `anchor build` (normal, not demo).
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { IDL_PATH } from './generate-client.js';

const BUILT = fileURLToPath(new URL('../../../target/idl/allowance_vault.json', import.meta.url));

const [committed, built] = await Promise.all([readFile(IDL_PATH, 'utf8'), readFile(BUILT, 'utf8')]);
if (committed !== built) {
  console.error(
    `${IDL_PATH} differs from ${BUILT}. Copy the built IDL over it, then run generate and commit.`,
  );
  process.exitCode = 1;
}
