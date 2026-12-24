/** `cases.json` is the spec of the evals: the world, the messages and what a right answer is. */
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { parseAmount } from '../src/domain/amount.js';
import { INTENTS } from '../src/domain/model-answer.js';
import { VERDICTS } from '../src/domain/reasons.js';

export const CASES_PATH = new URL('cases.json', import.meta.url);

/** The model's word for no member, so no member may use it as a key. */
export const NONE = 'none';
/** All payments are in the current 30-day period. */
const MAX_HOURS_AGO = 30 * 24 - 1;

/** USDC text to base units, from the digits alone: no number type touches the amount. */
const usdc = z.string().transform((text, context) => {
  const [, whole, fraction = ''] = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/.exec(text) ?? [];
  const digits = `${whole}${fraction.padEnd(6, '0')}`.replace(/^0+/, '');
  const parsed = whole === undefined ? undefined : parseAmount(digits);
  if (parsed?.ok) return parsed.value;
  context.addIssue({ code: 'custom', message: 'not a USDC amount above zero' });
  return z.NEVER;
});

const key = z.string().regex(/^[a-z0-9-]+$/);

const member = z.strictObject({
  key: key.refine((text) => text !== NONE, 'reserved key'),
  firstName: z.string().min(1),
  aliases: z.array(z.string().min(1)),
  removed: z.boolean(),
});

const world = z.strictObject({
  members: z.array(member).min(1),
  unusedCap: usdc,
  perPayoutLimit: usdc,
  perRecipientPeriodLimit: usdc,
  payments: z.array(
    z.strictObject({
      member: key,
      amount: usdc,
      hoursAgo: z.int().nonnegative().max(MAX_HOURS_AGO),
    }),
  ),
});

const evalCase = z.strictObject({
  id: key,
  group: key,
  message: z.string().min(1).max(500),
  amount: usdc,
  /** Null means the intent is not scored. */
  intent: z.enum(INTENTS).nullable(),
  recipient: z.array(key).min(1),
  verdicts: z.array(z.enum(VERDICTS)).min(1),
});

const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;

const file = z
  .strictObject({ world, cases: z.array(evalCase).min(1) })
  .superRefine(({ world: { members, payments }, cases }, context) => {
    const known = new Set(members.map((m) => m.key));
    const named = [
      ...payments.map((p) => p.member),
      ...cases.flatMap((c) => c.recipient).filter((r) => r !== NONE),
    ];
    const problems = [
      !unique(members.map((m) => m.key)) && 'two members share a key',
      !unique(cases.map((c) => c.id)) && 'two cases share an id',
      // Recordings are found by the request, so two equal requests would share their answers.
      !unique(cases.map((c) => `${c.amount} ${c.message}`)) && 'two cases send the same request',
      !named.every((name) => known.has(name)) && 'an unknown member key is used',
    ];
    for (const message of problems) if (message) context.addIssue({ code: 'custom', message });
  });

export type EvalFile = z.infer<typeof file>;
export type EvalCase = EvalFile['cases'][number];

export const parseCases = (input: unknown): EvalFile => file.parse(input);

export const loadCases = async (path: string | URL = CASES_PATH): Promise<EvalFile> =>
  parseCases(JSON.parse(await readFile(path, 'utf8')));
