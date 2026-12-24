/** The `ModelPort` for CI: answers from recordings, keyed by a hash of the whole request. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { ModelInput, ModelPort } from '../../application/ports.js';
import { DEFAULT_DEEPSEEK_MODEL, requestBody, type DeepSeekModel } from './deepseek-request.js';
import { isStorable } from './storable.js';

const recording = z.strictObject({
  key: z.string().regex(/^[0-9a-f]{64}$/),
  modelId: z.string().regex(/^[\x20-\x7e]{1,100}$/),
  response: z.string().refine(isStorable).nullable(),
});
const recordings = z.array(recording);

export type Recording = z.infer<typeof recording>;

export const keyOfBody = (body: string): string => createHash('sha256').update(body).digest('hex');

export const recordingKey = (model: DeepSeekModel, input: ModelInput): string =>
  keyOfBody(requestBody(model, input));

/** Fixed words: a parse error would quote the file, which holds messages and names. */
export class InvalidRecordings extends Error {
  constructor() {
    super('the recordings file is not a list of recordings');
    this.name = 'InvalidRecordings';
  }
}

export async function loadRecordings(path: string): Promise<readonly Recording[]> {
  const text = await readFile(path, 'utf8');
  try {
    return recordings.parse(JSON.parse(text));
  } catch {
    throw new InvalidRecordings();
  }
}

/** Recordings of the same request answer in their order, each one once. */
export function createReplayModel(
  recorded: readonly Recording[],
  model: DeepSeekModel = DEFAULT_DEEPSEEK_MODEL,
): ModelPort {
  const unused = new Map<string, Recording[]>();
  for (const one of recorded) {
    const queue = unused.get(one.key);
    if (queue) queue.push(one);
    else unused.set(one.key, [one]);
  }
  return {
    async ask(input) {
      const next = unused.get(recordingKey(model, input))?.shift();
      if (!next) throw new Error('no recording is left for this request');
      return { modelId: next.modelId, response: next.response };
    },
  };
}
