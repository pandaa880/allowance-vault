/** The command line, checked whole before anything connects. */
import { parseArgs } from 'node:util';
import { z } from 'zod';

const text = z.string().min(1);
const proposalTarget = { sender: text, proposal: text };

const cliArgs = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('claims'),
    sender: text,
    stuck: z.boolean().default(false),
    format: z.enum(['text', 'json']).default('text'),
  }),
  z.strictObject({ command: z.literal('receipt'), ...proposalTarget }),
  z.strictObject({ command: z.literal('approve'), ...proposalTarget, decision: text }),
  z.strictObject({ command: z.literal('reject'), ...proposalTarget }),
  z.strictObject({ command: z.literal('start'), ...proposalTarget }),
]);

export type CliArgs = z.infer<typeof cliArgs>;

export const USAGE = `usage:
  claims  --sender <id> [--stuck] [--format text|json]
  receipt --sender <id> --proposal <id>
  approve --sender <id> --proposal <id> --decision <id>
  reject  --sender <id> --proposal <id>
  start   --sender <id> --proposal <id>`;

/** Its message never repeats what was typed, which could be anything. */
export class UsageError extends Error {
  constructor(problem: string) {
    super(problem);
    this.name = 'UsageError';
  }
}

const COMMANDS = new Set(['claims', 'receipt', 'approve', 'reject', 'start']);

function optionsOf(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        sender: { type: 'string' },
        proposal: { type: 'string' },
        decision: { type: 'string' },
        stuck: { type: 'boolean' },
        format: { type: 'string' },
      },
    }).values;
  } catch {
    throw new UsageError('unknown option, stray argument or missing value');
  }
}

export function parseCliArgs([command, ...rest]: readonly string[]): CliArgs {
  if (command === undefined || !COMMANDS.has(command)) throw new UsageError('unknown command');
  const parsed = cliArgs.safeParse({ ...optionsOf(rest), command });
  if (parsed.success) return parsed.data;
  // An option of another command arrives as an unrecognised key with no path.
  const problems = parsed.error.issues.map((issue) =>
    issue.path.length ? `--${String(issue.path[0])}` : 'an option this command does not take',
  );
  throw new UsageError(`${command}: missing or invalid ${problems.join(', ')}`);
}
