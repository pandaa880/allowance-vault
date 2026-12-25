import { generateKeyPairSigner } from '@solana/kit';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTemporal } from '../../../payout-workflow/test/support/harness.js';
import { createVaultService } from '../../src/infrastructure/service.js';
import { createTestDatabase } from '../support/database.js';
import { newAddress, TERMS } from '../support/history.js';

let env: TestWorkflowEnvironment;
let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  env = await startTemporal();
  database = await createTestDatabase();
}, 180_000);

afterAll(async () => {
  await env?.teardown();
  await database?.drop();
});

describe('a service that cannot start', { timeout: 120_000 }, () => {
  it('says that its port is taken', async () => {
    const holder = createServer();
    holder.listen(0, '127.0.0.1');
    await once(holder, 'listening');
    const address = holder.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const service = createVaultService({
      databaseUrl: database.pool.options.connectionString ?? '',
      rpcUrl: 'http://127.0.0.1:1',
      genesisHash: newAddress(),
      usdcMint: newAddress(),
      temporalAddress: env.address,
      temporalNamespace: 'default',
      partnerUrl: 'http://127.0.0.1:1',
      partnerAttester: TERMS.attester,
      partnerSettlement: TERMS.settlement,
      feePayer: await generateKeyPairSigner(),
      webhookSecret: `whsec_${Buffer.alloc(32, 7).toString('base64')}`,
      webhookPort: port,
      report: () => undefined,
    });

    try {
      await expect(service.run(new AbortController().signal)).rejects.toMatchObject({
        code: 'EADDRINUSE',
      });
    } finally {
      holder.close();
    }
  });
});
