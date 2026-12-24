/** A stand-in for the model provider on 127.0.0.1, so the real `fetch` is what is tested. */
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { afterEach } from 'vitest';

export interface Seen {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  /** Resolves when the connection this request came on is gone, or the reply is done. */
  readonly closed: Promise<unknown>;
}

export type Handler = (response: ServerResponse, call: number) => void;

/** A chat completion, as the provider words it. */
export const completionJson = (
  content: string | null,
  extra: { finish?: unknown; model?: unknown; fingerprint?: unknown } = {},
): string =>
  JSON.stringify({
    id: 'chat-1',
    model: 'model' in extra ? extra.model : 'deepseek-flash',
    system_fingerprint: 'fingerprint' in extra ? extra.fingerprint : 'fp_test',
    choices: [
      {
        index: 0,
        finish_reason: 'finish' in extra ? extra.finish : 'stop',
        message: { role: 'assistant', content },
      },
    ],
  });

export const reply =
  (body: string, status = 200): Handler =>
  (response) => {
    response.writeHead(status, { 'Content-Type': 'application/json' }).end(body);
  };

/** Closes every server a test started. Call at the top of a test file. */
export function useModelServers() {
  const open: (() => void)[] = [];
  afterEach(() => {
    for (const close of open.splice(0)) close();
  });

  return async function serve(handle: Handler) {
    const requests: Seen[] = [];
    const server = createServer((request, response) => {
      const closed = once(response, 'close');
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const { method, url, headers } = request;
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push({ method, url, headers, body, closed });
        handle(response, requests.length);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    open.push(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
  };
}
