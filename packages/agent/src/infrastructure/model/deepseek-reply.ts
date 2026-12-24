/** What we take from a chat completion. Everything else in it is ignored. */
import { z } from 'zod';
import { isStorable } from './storable.js';

const MAX_MODEL_ID_LENGTH = 100;

const choice = z.object({
  finish_reason: z.unknown(),
  message: z.object({ content: z.string().nullable() }),
});

const completion = z.object({
  // Only labels, so a reply without them still has its answer read.
  model: z.unknown().optional(),
  system_fingerprint: z.unknown().optional(),
  choices: z.tuple([choice], z.unknown()),
});

const tokens = z.int().nonnegative();
const withUsage = z.object({
  usage: z.object({ prompt_tokens: tokens, completion_tokens: tokens }),
});

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
}

/** Null, never a throw, when the body has no well-formed token counts. */
export function parseUsage(body: string): TokenUsage | null {
  try {
    const { usage } = withUsage.parse(JSON.parse(body));
    return { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens };
  } catch {
    return null;
  }
}

const printable = (value: unknown): string =>
  typeof value === 'string' ? value.replaceAll(/[^\x20-\x7e]/g, '').trim() : '';

/** The reply chooses these strings, so they are cut down to short printable ASCII. */
function modelIdOf(model: unknown, fingerprint: unknown): string {
  const name = printable(model).slice(0, MAX_MODEL_ID_LENGTH);
  if (!name) return 'unknown';
  const print = printable(fingerprint);
  const both = `${name}/${print}`;
  return print && both.length <= MAX_MODEL_ID_LENGTH ? both : name;
}

/** Throws on a body that is not a chat completion. Only a finished answer is passed on. */
export function parseReply(body: string) {
  const { model, system_fingerprint, choices } = completion.parse(JSON.parse(body));
  const [{ finish_reason, message }] = choices;
  const { content } = message;
  const usable = finish_reason === 'stop' && content !== null && isStorable(content);
  return {
    modelId: modelIdOf(model, system_fingerprint),
    response: usable ? content : null,
  };
}
