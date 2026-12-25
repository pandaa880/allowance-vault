// The command line, checked whole before anything connects.
import { parseArgs } from 'node:util';
import { z } from 'zod';

/** The last millisecond a JS `Date` can hold. */
const MAX_DATE_MS = 8_640_000_000_000_000;

/** A calendar date (read as UTC), or a date-time with its offset: nothing local, no roll over. */
const isoTime = z
  .union([z.iso.date(), z.iso.datetime({ offset: true })])
  .transform((text) => Date.parse(text));
const unixMs = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().max(MAX_DATE_MS));
const time = z.union([unixMs, isoTime], {
  error: 'must be unix ms, YYYY-MM-DD, or a date-time with Z or an offset',
});

const cliArgs = z.object({
  from: time,
  to: time,
  apply: z.boolean(),
  /** Present only with `--chain`: the third side. */
  chain: z.literal(true).optional(),
  format: z.enum(['md', 'json']),
});

export type CliArgs = z.infer<typeof cliArgs>;

/** Throws on an unknown option or a value that cannot be read, naming the option. */
export function parseCliArgs(args: readonly string[]): CliArgs {
  const { values } = parseArgs({
    args: [...args],
    options: {
      apply: { type: 'boolean', default: false },
      chain: { type: 'boolean' },
      from: { type: 'string' },
      to: { type: 'string' },
      format: { type: 'string', default: 'md' },
    },
  });
  const parsed = cliArgs.safeParse(values);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((i) => `--${String(i.path[0])}: ${i.message}`);
  throw new Error(problems.join('; '));
}
