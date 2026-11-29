import { serve } from '@hono/node-server';
import {
  createMockPartner,
  type MockPartnerConfig,
  type MockPartnerHandle,
} from '../../src/index.js';

interface ClosableServer {
  on(event: string, listener: (error: unknown) => void): unknown;
  close(cb: (error?: unknown) => void): unknown;
  closeAllConnections?: () => void;
}

export interface StartedTestPartner {
  readonly partner: MockPartnerHandle;
  readonly baseUrl: string;
  close(): Promise<void>;
}

export async function startTestPartner(config: MockPartnerConfig): Promise<StartedTestPartner> {
  const partner = createMockPartner(config);
  let server: ClosableServer | undefined;

  const port = await new Promise<number>((resolve, reject) => {
    const instance: ClosableServer = serve(
      {
        fetch: partner.app.fetch,
        port: 0,
        hostname: '127.0.0.1',
      },
      (info) => {
        resolve(info.port);
      },
    );
    server = instance;
    instance.on('error', reject);
  });

  return {
    partner,
    baseUrl: `http://127.0.0.1:${port}`,
    async close(): Promise<void> {
      partner.abortHangingRequests();
      if (!server) {
        return;
      }
      server.closeAllConnections?.();
      const activeServer = server;
      await new Promise<void>((resolve, reject) => {
        activeServer.close((error) => {
          if (error) {
            reject(error instanceof Error ? error : new Error('failed to close server'));
            return;
          }
          resolve();
        });
      });
    },
  };
}
