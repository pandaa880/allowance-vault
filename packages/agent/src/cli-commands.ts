/** One function per command, each returning what to print and the exit code. */
import { randomUUID } from 'node:crypto';
import type { ProposalReply, ProposalView } from './application/proposals.js';
import type { AgentService } from './application/service.js';
import type { CliArgs } from './cli-args.js';
import { claimsText, toSafeJson } from './cli-render.js';

export interface Outcome {
  readonly exitCode: 0 | 1 | 2;
  readonly out?: string;
  /** For stderr: fixed words, refusal and reason kinds and ids only. */
  readonly error?: string;
}

export const NO_LOGIN_NOTICE =
  'note: slice 2b has no login, so the receipt cannot prove who approved.';

/** `migrate` needs no service, so the entry file runs it. */
export type ServiceArgs = Exclude<CliArgs, { command: 'migrate' }>;
type Args<Name extends CliArgs['command']> = Extract<CliArgs, { command: Name }>;
/** Writes a line at once, for what must be on screen before the command ends. */
type Note = (line: string) => void;

const done = (value: unknown): Outcome => ({ exitCode: 0, out: toSafeJson(value) });
const refused = ({ kind }: { readonly kind: string }): Outcome => ({
  exitCode: 1,
  error: `refused: ${kind}`,
});

const NOT_STARTED = 'approved, but the payout could not be started: it will be retried';

/** One shell word, whatever it holds. `--name=` also takes a value that starts with a dash. */
const option = (name: string, value: string): string =>
  `--${name}='${value.replaceAll("'", `'\\''`)}'`;

const approveLine = (sender: string, { proposalId, decisionId }: ProposalReply): string =>
  [
    'pnpm --filter @allowance-vault/agent cli approve',
    option('sender', sender),
    option('proposal', proposalId),
    option('decision', decisionId ?? ''),
  ].join(' ');

/** What happens next, in one line. `start` is null when an earlier run permitted it. */
function nextStep(sender: string, reply: ProposalReply): Pick<Outcome, 'exitCode' | 'error'> {
  const why = reply.reasons.join(', ');
  switch (reply.state) {
    case 'denied':
      return { exitCode: 1, error: `denied: ${why}` };
    case 'awaiting_approval': {
      const error = `waiting for approval (${why}), to approve: ${approveLine(sender, reply)}`;
      return { exitCode: 0, error };
    }
    case 'permitted':
      if (reply.start === 'failed') return { exitCode: 1, error: NOT_STARTED };
      if (reply.start === 'started') return { exitCode: 0, error: 'approved and started' };
      return {
        exitCode: 0,
        error:
          'approved earlier, nothing new was started now: check it with `claims`, or use `start`',
      };
    case 'closed':
      return { exitCode: 1, error: 'closed: it was rejected or it expired' };
    case 'received':
      return { exitCode: 1, error: 'not decided yet: run it again with the same --request' };
    default: {
      const unhandled: never = reply.state;
      throw new Error(`unhandled state: ${typeof unhandled}`);
    }
  }
}

async function propose(service: AgentService, args: Args<'propose'>, note: Note): Promise<Outcome> {
  const requestId = args.request ?? randomUUID();
  // Before anything is sent: a run that dies can be repeated with it and cannot pay twice.
  note(`request ${requestId} (if this run fails, repeat it with --request ${requestId})`);
  const proposed = await service.propose({
    senderId: args.sender,
    requestId,
    request: {
      kind: 'message',
      message: args.message,
      amount: args.amount.toString(),
      route: 'PARTNER',
    },
  });
  if (!proposed.ok) return refused(proposed.error);
  return { ...nextStep(args.sender, proposed.value), out: toSafeJson(proposed.value) };
}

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
  return { exitCode: 1, out: printed, error: NOT_STARTED };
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

export async function runCommand(
  service: AgentService,
  args: ServiceArgs,
  note: Note,
): Promise<Outcome> {
  switch (args.command) {
    case 'propose':
      return propose(service, args, note);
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
