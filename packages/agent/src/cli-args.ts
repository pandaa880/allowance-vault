/** The command line, checked whole before anything connects. */
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { parseUsdc } from './domain/amount.js';
import { isSenderId } from './domain/period.js';
import { messageText } from './domain/request.js';

const text = z.string().min(1);
const proposalTarget = { sender: text, proposal: text };
const usdc = z.string().transform((input, context) => {
  const parsed = parseUsdc(input);
  if (parsed.ok) return parsed.value;
  context.addIssue({ code: 'custom', message: parsed.error.kind });
  return z.NEVER;
});

const cliArgs = z.discriminatedUnion('command', [
  // Checked as the service checks them, so a bad one is refused before anything connects.
  z.strictObject({
    command: z.literal('propose'),
    sender: z.string().refine(isSenderId),
    message: messageText,
    amount: usdc,
    request: z.guid().toLowerCase().optional(),
  }),
  z.strictObject({ command: z.literal('migrate') }),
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
  propose --sender <id> --message <text> --amount <USDC> [--request <uuid>]
  migrate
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

const COMMANDS = new Set(['propose', 'migrate', 'claims', 'receipt', 'approve', 'reject', 'start']);

function optionsOf(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        sender: { type: 'string' },
        message: { type: 'string' },
        amount: { type: 'string' },
        request: { type: 'string' },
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
