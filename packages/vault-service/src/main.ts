// `main.ts` runs the service; `main.ts migrate` and `main.ts track <allowance>` prepare it.
import { createChainRpc, migrateChain, PgEventStore, track } from '@allowance-vault/events/chain';
import { createPgPool, migrate } from '@allowance-vault/ledger';
import { createSolanaRpc, isAddress } from '@solana/kit';
import { migrateVault } from './infrastructure/pg/migrate.js';
import { logReport, runEntry, stopSignal, UsageError } from './infrastructure/process.js';
import { createVaultService } from './infrastructure/service.js';
import { clusterSettings, databaseSettings, serviceSettings } from './infrastructure/settings.js';

async function withPool(
  databaseUrl: string,
  work: (pool: ReturnType<typeof createPgPool>) => Promise<unknown>,
) {
  const pool = createPgPool(databaseUrl);
  try {
    await work(pool);
  } finally {
    await pool.end();
  }
}

await runEntry(async () => {
  const [command, argument] = process.argv.slice(2);
  switch (command) {
    case undefined: {
      const settings = await serviceSettings(process.env);
      await createVaultService({ ...settings, report: logReport }).run(stopSignal());
      return;
    }
    case 'migrate':
      await withPool(await databaseSettings(process.env), async (pool) => {
        await migrate(pool);
        await migrateChain(pool);
        await migrateVault(pool);
      });
      return;
    case 'track': {
      if (argument === undefined || !isAddress(argument)) {
        throw new UsageError('track needs an allowance address');
      }
      const { databaseUrl, rpcUrl, genesisHash, usdcMint } = await clusterSettings(process.env);
      await withPool(databaseUrl, (pool) =>
        track(
          {
            rpc: createChainRpc(createSolanaRpc(rpcUrl)),
            store: new PgEventStore(pool),
            config: { genesisHash, mints: new Set([usdcMint]) },
          },
          argument,
        ),
      );
      return;
    }
    default:
      throw new UsageError('unknown command');
  }
});
