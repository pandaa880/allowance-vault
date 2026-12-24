/** Settings from the environment, checked before anything connects. No file is read. */
import { z } from 'zod';
import {
  DEEPSEEK_MODELS,
  DEFAULT_DEEPSEEK_MODEL,
} from './infrastructure/model/deepseek-request.js';

const url = (protocol: RegExp) => z.url({ protocol });

/** All that `migrate` needs. */
const databaseSettings = z.object({ DATABASE_URL: url(/^postgres(ql)?$/) });
const settings = databaseSettings.extend({
  TEMPORAL_ADDRESS: z.string().min(1).default('localhost:7233'),
  TEMPORAL_NAMESPACE: z.string().min(1).default('default'),
});
const workerSettings = settings.extend({ PARTNER_URL: url(/^https?$/) });
/** Apart from the others: only a process that calls the model needs the key. */
const modelSettings = z.object({
  // Printable ASCII with no space, so it is safe in a header: no blank value, no line break.
  DEEPSEEK_API_KEY: z.string().regex(/^[\x21-\x7e]+$/),
  DEEPSEEK_MODEL: z.enum(DEEPSEEK_MODELS).default(DEFAULT_DEEPSEEK_MODEL),
});

/** Names the variables only: a value can be a connection string with a password in it. */
export class InvalidSettings extends Error {
  constructor(names: readonly string[]) {
    super(`missing or invalid setting: ${names.join(', ')}`);
    this.name = 'InvalidSettings';
  }
}

function read<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const parsed = schema.safeParse(env);
  if (parsed.success) return parsed.data;
  throw new InvalidSettings([...new Set(parsed.error.issues.map((i) => String(i.path[0])))]);
}

export const readDatabaseSettings = (env: NodeJS.ProcessEnv) => read(databaseSettings, env);
export const readSettings = (env: NodeJS.ProcessEnv) => read(settings, env);
export const readWorkerSettings = (env: NodeJS.ProcessEnv) => read(workerSettings, env);
export const readModelSettings = (env: NodeJS.ProcessEnv) => read(modelSettings, env);
