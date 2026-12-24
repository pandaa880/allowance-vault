/** One function per command, each returning what to print and the exit code. */
import type { ProposalView } from './application/proposals.js';
import type { AgentService } from './application/service.js';
import type { CliArgs } from './cli-args.js';
import { claimsText, toSafeJson } from './cli-render.js';

export interface Outcome {
  readonly exitCode: 0 | 1 | 2;
  readonly out?: string;
  /** Fixed words and refusal kinds only. */
  readonly error?: string;
}

export const NO_LOGIN_NOTICE =
  'note: slice 2b has no login, so the receipt cannot prove who approved.';

type Args<Name extends CliArgs['command']> = Extract<CliArgs, { command: Name }>;

const done = (value: unknown): Outcome => ({ exitCode: 0, out: toSafeJson(value) });
const refused = ({ kind }: { readonly kind: string }): Outcome => ({
  exitCode: 1,
  error: `refused: ${kind}`,
});

async function claims(service: AgentService, args: Args<'claims'>): Promise<Outcome> {
  const listed = await service.listClaims(args.sender);
  if (!listed.ok) return refused(listed.error);
  const shown = args.stuck ? listed.value.filter((c) => c.health === 'stuck') : listed.value;
  return {
    exitCode: shown.some((c) => c.health === 'stuck') ? 2 : 0,
    out: args.format === 'json' ? toSafeJson(shown) : claimsText(shown),
  };
}

async function approve(service: AgentService, args: Args<'approve'>): Promise<Outcome> {
  const approved = await service.approve(args.sender, args.proposal, args.decision);
  if (!approved.ok) {
    // Some refusals are stored: show what there is to look at now.
    const now: ProposalView | undefined =
      'proposal' in approved.error ? approved.error.proposal : undefined;
    return { ...refused(approved.error), ...(now ? { out: toSafeJson(now) } : {}) };
  }
  const printed = `${toSafeJson(approved.value)}\n${NO_LOGIN_NOTICE}`;
  if (approved.value.start !== 'failed') return { exitCode: 0, out: printed };
  return {
    exitCode: 1,
    out: printed,
    error: 'approved, but the payout could not be started: it will be retried',
  };
}

async function start(service: AgentService, args: Args<'start'>): Promise<Outcome> {
  const started = await service.startByHand(args.sender, args.proposal);
  if (!started.ok) return refused(started.error);
  if (started.value === 'failed') {
    return { exitCode: 1, error: 'the payout could not be started' };
  }
  if (started.value === 'duplicate') {
    const error =
      'nothing new was started: this payout has a workflow already, check it in Temporal';
    return { exitCode: 1, error };
  }
  return done({ proposalId: args.proposal, start: started.value });
}

export async function runCommand(service: AgentService, args: CliArgs): Promise<Outcome> {
  switch (args.command) {
    case 'claims':
      return claims(service, args);
    case 'approve':
      return approve(service, args);
    case 'start':
      return start(service, args);
    case 'receipt': {
      const found = await service.receipt(args.sender, args.proposal);
      return found.ok ? done(found.value) : refused(found.error);
    }
    case 'reject': {
      const rejected = await service.reject(args.sender, args.proposal);
      return rejected.ok ? done(rejected.value) : refused(rejected.error);
    }
    default: {
      // A new command does not compile until it has a case of its own.
      const unhandled: never = args;
      throw new Error(`unhandled command: ${typeof unhandled}`);
    }
  }
}
