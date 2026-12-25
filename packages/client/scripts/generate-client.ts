// Renders the Codama client from the committed IDL. Used by `generate` and by the drift test.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rootNodeFromAnchor, type AnchorIdl } from '@codama/nodes-from-anchor';
import { renderVisitor } from '@codama/renderers-js';
import { createFromRoot } from 'codama';
import { z } from 'zod';

export const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
export const IDL_PATH = fileURLToPath(new URL('../idl/allowance_vault.json', import.meta.url));

// Only the outline is checked here: Codama reads the rest and fails on what it cannot render.
const idlSchema = z.custom<AnchorIdl>(
  (value) =>
    z.looseObject({ address: z.string(), instructions: z.array(z.unknown()) }).safeParse(value)
      .success,
);

/** Writes the client into `outDir`, replacing what is there. */
export async function generateClient(outDir: string): Promise<void> {
  const idl = idlSchema.parse(JSON.parse(await readFile(IDL_PATH, 'utf8')));
  const codama = createFromRoot(rootNodeFromAnchor(idl));
  await codama.accept(
    renderVisitor(PACKAGE_DIR, {
      // `renderVisitor` joins this to the package folder, so it is given relative to it.
      generatedFolder: relative(PACKAGE_DIR, outDir),
      importExtension: 'js',
      // Only `@solana/kit` may be imported: no other runtime package is installed.
      kitImportStrategy: 'rootOnly',
      syncPackageJson: false,
    }),
  );
  await allowUndefinedProgramAddress(join(outDir, 'instructions'));
}

const PROGRAM_ADDRESS_OPTION =
  'programAddress?: TProgramAddress | { readonly address: TProgramAddress };';

/**
 * renderers-js 2.9.1 passes a possibly `undefined` program address into this optional property,
 * which `exactOptionalPropertyTypes` refuses. A type-only change: the code already handles it.
 */
async function allowUndefinedProgramAddress(folder: string): Promise<void> {
  const files = await readdir(folder);
  await Promise.all(
    files.map(async (file) => {
      const path = join(folder, file);
      const code = await readFile(path, 'utf8');
      const widened = `${PROGRAM_ADDRESS_OPTION.slice(0, -1)} | undefined;`;
      await writeFile(path, code.replaceAll(PROGRAM_ADDRESS_OPTION, widened));
    }),
  );
}
