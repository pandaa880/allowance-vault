import { serve } from '@hono/node-server';
import type { MockPartnerHandle } from './hono-server.js';

export interface ServeOptions {
  /** 0 (the default) picks a free port. */
  readonly port?: number;
  /** Loopback by default: the mock is never exposed beyond this machine unless asked. */
  readonly hostname?: string;
}

export interface ServedMockPartner {
  readonly baseUrl: string;
  /** Ends hanging requests, drops open connections and stops listening. */
  close(): Promise<void>;
}

// Structural types keep src/ independent of @types/node while matching the Node server it returns.
interface ClosableServer {
  once(event: 'error', listener: (error: unknown) => void): unknown;
  close(callback: (error?: unknown) => void): unknown;
  closeAllConnections?: () => void;
}

/**
 * Serves a mock partner over real HTTP with Hono's Node adapter, so callers in another process
 * (a worker that a test kills, the slice 4 hosted demo) reach the same partner and store. The
 * adapter gives the faults their real shape: `drop` destroys the socket, and a client that goes
 * away aborts the request, which ends a `hang`.
 */
export async function serveMockPartner(
  partner: MockPartnerHandle,
  { port = 0, hostname = '127.0.0.1' }: ServeOptions = {},
): Promise<ServedMockPartner> {
  let server: ClosableServer | undefined;
  const boundPort = await new Promise<number>((resolve, reject) => {
    const instance: ClosableServer = serve({ fetch: partner.app.fetch, port, hostname }, (info) =>
      resolve(info.port),
    );
    server = instance;
    instance.once('error', reject);
  });

  return {
    baseUrl: `http://${hostname}:${boundPort}`,
    async close(): Promise<void> {
      partner.abortHangingRequests();
      if (!server) return;
      const active = server;
      active.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        active.close((error) =>
          error
            ? reject(error instanceof Error ? error : new Error('failed to close server'))
            : resolve(),
        );
      });
    },
  };
}
