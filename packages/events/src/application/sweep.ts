// A cursor alone can skip silently, so the stored events are compared with the accounts
// themselves (ADR 0018, point 7).
import { findClaimAddress, type ClaimState } from '@allowance-vault/client';
import { address, type Address, type Signature } from '@solana/kit';
import {
  compareWithChain,
  openClaimNumbers,
  type ChainAccounts,
  type Difference,
} from '../domain/compare.js';
import { CursorLostError, NodeAnswerError } from '../domain/errors.js';
import { decodeAllowance, decodeClaim } from './accounts.js';
import { readFrom } from './catch-up.js';
import type { AccountsAnswer, AllowanceSession, Cursor, RawAccount, ReaderDeps } from './ports.js';

const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
/** The most `getMultipleAccounts` takes. */
const ACCOUNTS_PER_REQUEST = 100;

export type SweepResult =
  | { readonly outcome: 'trusted' }
  | { readonly outcome: 'untrusted'; readonly differences: Difference[] }
  /**
   * The accounts moved while we read; try again later. Trust was not raised, and is gone if there
   * were differences before the whole history was read again.
   */
  | { readonly outcome: 'changed'; readonly differences: Difference[] }
  | { readonly outcome: 'busy' };

const CHANGED: SweepResult = { outcome: 'changed', differences: [] };
const CURSOR_LOST: Difference = { name: 'cursor_lost' };

async function readAccounts(
  deps: ReaderDeps,
  addresses: ReadonlyArray<Address>,
  minContextSlot: bigint | undefined,
  signal?: AbortSignal,
): Promise<AccountsAnswer> {
  const accounts: (RawAccount | null)[] = [];
  let slot: bigint | undefined;
  for (let start = 0; start < addresses.length; start += ACCOUNTS_PER_REQUEST) {
    const chunk = addresses.slice(start, start + ACCOUNTS_PER_REQUEST);
    const answer = await deps.rpc.getAccounts(chunk, { minContextSlot }, signal);
    accounts.push(...answer.accounts);
    if (slot === undefined || answer.slot < slot) slot = answer.slot;
  }
  if (slot === undefined) throw new NodeAnswerError('no accounts were asked for');
  return { slot, accounts };
}

const sameAccount = (a: RawAccount | null, b: RawAccount | null): boolean =>
  a === null || b === null ? a === b : a.owner === b.owner && Buffer.from(a.data).equals(b.data);

const unchanged = (before: AccountsAnswer, after: AccountsAnswer): boolean =>
  before.accounts.every((account, i) => sameAccount(account, after.accounts[i] ?? null));

function allowanceIn(account: RawAccount | null | undefined) {
  if (account === null || account === undefined) {
    throw new NodeAnswerError('the node has no account for a tracked allowance');
  }
  const decoded = decodeAllowance(account);
  if (!decoded.ok)
    throw new NodeAnswerError(`the allowance account is unusable: ${decoded.reason}`);
  return decoded.data;
}

/** A closed claim has no account, unless a stranger has sent lamports to its address. */
function claimIn(
  account: RawAccount | null,
  allowance: Address,
  number: bigint,
): ClaimState | null {
  if (account === null) return null;
  if (account.owner === SYSTEM_PROGRAM && account.data.length === 0) return null;
  const decoded = decodeClaim(account);
  if (!decoded.ok || decoded.data.allowance !== allowance || decoded.data.number !== number) {
    throw new NodeAnswerError(`the account of claim ${number} is unusable`);
  }
  return decoded.data.state;
}

interface Reading {
  readonly answer: AccountsAnswer;
  /** The allowance's address, then one per number in `numbers`. */
  readonly addresses: ReadonlyArray<Address>;
  readonly numbers: ReadonlyArray<bigint>;
}

/** The allowance and its open claims in one reading, or `null` if it moved meanwhile. */
async function firstReading(
  deps: ReaderDeps,
  session: AllowanceSession,
  allowance: Address,
  signal?: AbortSignal,
): Promise<Reading | null> {
  const lead = await readAccounts(deps, [allowance], undefined, signal);
  const { nextClaim } = allowanceIn(lead.accounts[0]);
  const numbers = openClaimNumbers(await session.events(), nextClaim);
  const claims = await Promise.all(numbers.map((number) => findClaimAddress(allowance, number)));
  const addresses = [allowance, ...claims];
  const answer = await readAccounts(deps, addresses, lead.slot, signal);
  return unchanged(lead, answer) ? { answer, addresses, numbers } : null;
}

function chainAccounts(allowance: Address, { answer, numbers }: Reading): ChainAccounts {
  const [first, ...rest] = answer.accounts;
  const { nextClaim, rulesVersion, trackedFunds } = allowanceIn(first);
  const claims = new Map(
    numbers.map((number, i) => [number, claimIn(rest[i] ?? null, allowance, number)]),
  );
  return { nextClaim, rulesVersion, trackedFunds, claims };
}

/**
 * Reads the events up to now, then the accounts again: no reading if they moved in between.
 *
 * No work limit here: the accounts hold everything up to their slot, so events read only in part
 * would differ from them, and a complete history would be distrusted.
 */
async function readBetween(
  deps: ReaderDeps,
  session: AllowanceSession,
  allowance: Address,
  before: Reading,
  { from, keep }: { readonly from: Cursor | null; readonly keep?: Cursor | null },
  signal?: AbortSignal,
): Promise<{ readonly reading: Reading | null; readonly listed: ReadonlySet<Signature> }> {
  const { listed } = await readFrom(deps, session, allowance, from, { keep }, signal);
  // Not from before the newest event just read, or the two could not agree.
  const read = (await session.cursor())?.slot ?? 0n;
  const atLeast = read > before.answer.slot ? read : before.answer.slot;
  const answer = await readAccounts(deps, before.addresses, atLeast, signal);
  const reading = unchanged(before.answer, answer) ? { ...before, answer } : null;
  return { reading, listed };
}

async function judge(
  session: AllowanceSession,
  allowance: Address,
  reading: Reading,
  known: Difference[] = [],
): Promise<SweepResult> {
  const found = compareWithChain(await session.events(), chainAccounts(allowance, reading));
  const differences = [...known, ...found];
  const trusted = differences.length === 0;
  await session.setTrusted(trusted);
  return trusted ? { outcome: 'trusted' } : { outcome: 'untrusted', differences };
}

/** `null` if the node no longer lists the cursor; the allowance is then distrusted already. */
async function sinceCursor(
  deps: ReaderDeps,
  session: AllowanceSession,
  allowance: Address,
  first: Reading,
  from: Cursor | null,
  signal?: AbortSignal,
): Promise<SweepResult | null> {
  try {
    const { reading } = await readBetween(deps, session, allowance, first, { from }, signal);
    return reading === null ? CHANGED : await judge(session, allowance, reading);
  } catch (error) {
    if (error instanceof CursorLostError) return null;
    throw error;
  }
}

async function sweepLocked(
  deps: ReaderDeps,
  session: AllowanceSession,
  allowance: Address,
  signal?: AbortSignal,
): Promise<SweepResult> {
  const first = await firstReading(deps, session, allowance, signal);
  if (first === null) return CHANGED;
  const start = await session.cursor();
  const result = await sinceCursor(deps, session, allowance, first, start, signal);
  if (result !== null && result.outcome !== 'untrusted') return result;
  // Distrusted from here on, so that a reading that fails now leaves it that way.
  const whole = { from: null, keep: start };
  const third = await readBetween(deps, session, allowance, first, whole, signal);
  if (third.reading === null) {
    const differences = result?.differences ?? [CURSOR_LOST];
    return { outcome: 'changed', differences };
  }
  // The history may agree, but until a later slot takes its place we cannot read on from a cursor
  // that the node does not list.
  const stuck =
    start !== null &&
    !third.listed.has(start.signature) &&
    (await session.cursor())?.slot === start.slot;
  return judge(session, allowance, third.reading, stuck ? [CURSOR_LOST] : []);
}

/** Catches up, and says whether the stored events agree with the chain. */
export async function sweep(
  deps: ReaderDeps,
  allowance: Address,
  signal?: AbortSignal,
): Promise<SweepResult> {
  const held = await deps.store.withAllowance(allowance, (session) =>
    sweepLocked(deps, session, allowance, signal),
  );
  return held.busy ? { outcome: 'busy' } : held.value;
}
