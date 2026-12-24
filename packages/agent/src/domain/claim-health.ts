/** When a permitted claim needs a person. Every time here comes from the database clock. */
import type { ClaimState } from '@allowance-vault/ledger';

/** `not_started`: we permitted it, and the ledger has never heard of it. */
export type ListedState = ClaimState | 'not_started';
export type ClaimHealth = 'stuck' | 'active' | 'past';

/** How long `resume` retries on its own; after that a person starts it. */
export const RESUME_WINDOW_MS = 15 * 60_000;
/** The longest a claim may sit in one state while a payout is running (OQ-13). */
export const STUCK_AFTER_MS = 30 * 60_000;
/** How long the workflow gets to end a hold after the hold has run out. */
export const HOLD_GRACE_MS = 30 * 60_000;

/** Never negative: a clock that stepped back must not make a claim look odd. */
export const ageMs = (sinceMs: number, nowMs: number): number => Math.max(0, nowMs - sinceMs);

const stuckIf = (late: boolean): ClaimHealth => (late ? 'stuck' : 'active');

interface Times {
  readonly sinceMs: number;
  readonly holdEndsAtMs: number | null;
  readonly nowMs: number;
}
type Rule = (times: Times) => ClaimHealth;

const never: Rule = () => 'past';
const afterResumeWindow: Rule = ({ sinceMs, nowMs }) =>
  stuckIf(ageMs(sinceMs, nowMs) >= RESUME_WINDOW_MS);
const afterStateAge: Rule = ({ sinceMs, nowMs }) =>
  stuckIf(ageMs(sinceMs, nowMs) >= STUCK_AFTER_MS);
/** A hold with no known end is a fault in the records: say so rather than wait for ever. */
const afterHoldEnd: Rule = ({ holdEndsAtMs, nowMs }) =>
  stuckIf(holdEndsAtMs === null || nowMs >= holdEndsAtMs + HOLD_GRACE_MS);

/** A `Record`, so a new claim state does not compile until someone decides its rule. */
const RULES: Readonly<Record<ListedState, Rule>> = {
  not_started: afterResumeWindow,
  requested: afterStateAge,
  reserved: afterStateAge,
  payout_unknown: afterStateAge,
  fx_hold: afterHoldEnd,
  paid: never,
  settled: never,
  failed: never,
  reversed: never,
};

export const claimHealth = (
  state: ListedState,
  sinceMs: number,
  holdEndsAtMs: number | null,
  nowMs: number,
): ClaimHealth => RULES[state]({ sinceMs, holdEndsAtMs, nowMs });
