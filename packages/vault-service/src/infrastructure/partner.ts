// The mock partner in chain mode: it takes claims from the vault into its settlement account.
import { createClusterRpc } from '@allowance-vault/client';
import {
  createFinalizedAccounts,
  createMockPartner,
  serveMockPartner,
  type NewPayoutOutcome,
} from '@allowance-vault/mock-partner';
import { createSolanaRpc } from '@solana/kit';
import type { PartnerSettings } from './settings.js';

export interface VaultPartnerConfig extends PartnerSettings {
  readonly outcome?: NewPayoutOutcome;
  readonly intervalMs?: number;
}

export function createVaultPartner(config: VaultPartnerConfig) {
  const rpc = createSolanaRpc(config.rpcUrl);
  const partner = createMockPartner({
    mode: 'strong',
    outcome: config.outcome ?? 'paid',
    webhook: { url: config.webhookUrl, secret: config.webhookSecret },
    chain: {
      rpc: createClusterRpc(rpc),
      accounts: createFinalizedAccounts(rpc),
      attester: config.attester,
      settlement: config.settlement,
      mints: new Set([config.usdcMint]),
      ...(config.feePayer ? { feePayer: config.feePayer } : {}),
      ...(config.intervalMs === undefined ? {} : { intervalMs: config.intervalMs }),
    },
  });
  return {
    partner,
    /** Serves and captures until `signal` aborts. */
    async run(signal: AbortSignal): Promise<void> {
      const served = await serveMockPartner(partner, { port: config.port, hostname: '127.0.0.1' });
      try {
        await partner.claims?.run(signal);
      } finally {
        await served.close();
      }
    },
  };
}

export const runVaultPartner = (config: VaultPartnerConfig, signal: AbortSignal): Promise<void> =>
  createVaultPartner(config).run(signal);
