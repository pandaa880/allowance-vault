/**
 * The live `ModelPort`: one HTTP request per `ask`. It does not retry, read the answer or time
 * out; the service does (`application/model-call.ts`).
 */
import type { ModelPort } from '../../application/ports.js';
import { parseReply, parseUsage, type TokenUsage } from './deepseek-reply.js';
import { DEFAULT_DEEPSEEK_MODEL, requestBody, type DeepSeekModel } from './deepseek-request.js';

const DEEPSEEK_BASE_URL = 'https://api.deepseek.com';
/** Far above a real answer and its keep-alive lines. */
export const MAX_REPLY_BYTES = 64 * 1024;

/** Carries a status at most: a cause could quote the key, the message or the reply. */
export class ModelRequestFailed extends Error {
  readonly status: number | undefined;

  constructor(status?: number) {
    super(`the model request failed${status === undefined ? '' : ` with status ${status}`}`);
    this.name = 'ModelRequestFailed';
    this.status = status;
  }
}

export interface DeepSeekOptions {
  readonly apiKey: string;
  readonly model?: DeepSeekModel | undefined;
  /** For tests only: never read from the environment. */
  readonly baseUrl?: string | undefined;
  /** Told of every reply body that was read; null when it gives no usable token counts. */
  readonly onUsage?: ((usage: TokenUsage | null) => void) | undefined;
}

/** Stops, and cancels the stream, as soon as the body is over the limit. */
async function readBody(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_REPLY_BYTES) throw new ModelRequestFailed();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createDeepSeekModel({
  apiKey,
  model = DEFAULT_DEEPSEEK_MODEL,
  baseUrl = DEEPSEEK_BASE_URL,
  onUsage,
}: DeepSeekOptions): ModelPort {
  /** `signal` also aborts the reading of the body. */
  const post = (body: string, signal: AbortSignal) =>
    fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body,
      signal,
      // A redirect would send the request, the family's names included, somewhere else.
      redirect: 'error',
    });

  return {
    async ask(input, signal) {
      try {
        const response = await post(requestBody(model, input), signal);
        if (!response.ok) {
          await response.body?.cancel();
          throw new ModelRequestFailed(response.status);
        }
        const body = await readBody(response);
        onUsage?.(parseUsage(body));
        return parseReply(body);
      } catch (error) {
        throw error instanceof ModelRequestFailed ? error : new ModelRequestFailed();
      }
    },
  };
}
