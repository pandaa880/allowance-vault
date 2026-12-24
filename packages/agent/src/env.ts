/** Settings from the environment, checked before anything connects. No file is read. */
import { z } from 'zod';

const url = (protocol: RegExp) => z.url({ protocol });

const settings = z.object({
  DATABASE_URL: url(/^postgres(ql)?$/),
  TEMPORAL_ADDRESS: z.string().min(1).default('localhost:7233'),
  TEMPORAL_NAMESPACE: z.string().min(1).default('default'),
});
const workerSettings = settings.extend({ PARTNER_URL: url(/^https?$/) });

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

export const readSettings = (env: NodeJS.ProcessEnv) => read(settings, env);
export const readWorkerSettings = (env: NodeJS.ProcessEnv) => read(workerSettings, env);
