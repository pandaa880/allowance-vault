// `pnpm --filter @allowance-vault/client generate`
import { join } from 'node:path';
import { generateClient, PACKAGE_DIR } from './generate-client.js';

await generateClient(join(PACKAGE_DIR, 'src/generated'));
