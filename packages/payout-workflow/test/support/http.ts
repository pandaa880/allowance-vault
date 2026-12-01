import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

interface FetchApp {
  fetch(request: Request): Response | Promise<Response>;
}

export interface HttpHandle {
  readonly baseUrl: string;
  close(): Promise<void>;
}

/** The mock partner's marker for "the response was already handled" (its hang and drop faults). */
const ALREADY_SENT = 'x-hono-already-sent';

async function toRequest(req: IncomingMessage, signal: AbortSignal): Promise<Request> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const item of [value ?? []].flat()) headers.append(name, item);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<unknown>) {
    if (Buffer.isBuffer(chunk)) chunks.push(chunk);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(`http://127.0.0.1${req.url ?? '/'}`, {
    method: req.method ?? 'GET',
    headers,
    signal,
    ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
  });
}

async function handle(app: FetchApp, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // A client that goes away (here: a killed worker process) aborts the request, which is what
  // ends the mock partner's `hang` fault.
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  try {
    const response = await app.fetch(await toRequest(req, abort.signal));
    if (response.headers.has(ALREADY_SENT)) {
      res.destroy();
      return;
    }
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    // The `drop` fault throws: the caller sees a dropped connection.
    res.destroy();
  }
}

/**
 * Serves a fetch-style app (the mock partner) on a random local port with `node:http`, so a worker
 * in another process can reach it. Test-only; no extra dependency.
 */
export async function serveOverHttp(app: FetchApp): Promise<HttpHandle> {
  const server = createServer((req, res) => void handle(app, req, res));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  const { port } = address;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
