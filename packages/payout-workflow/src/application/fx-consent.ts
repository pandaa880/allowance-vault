// The family's side of an FX hold (ADR 0014): the `reconfirm` Update, the `decline` signal and the
// wait that ends a hold. Runs inside the Temporal workflow sandbox: deterministic code only.
import {
  ApplicationFailure,
  condition,
  defineSignal,
  defineUpdate,
  setHandler,
} from '@temporalio/workflow';

export interface Reconfirmation {
  /** The rate the family was shown, paise per USDC. */
  readonly ratePaisePerUsdc: string;
}

/** An Update, not a signal: the caller learns at once when the rate it shows is stale. */
export const reconfirmUpdate = defineUpdate<void, [Reconfirmation]>('reconfirm');
export const declineSignal = defineSignal('decline');

export type HoldDecision =
  | { readonly kind: 'reconfirmed'; readonly ratePaisePerUsdc: string }
  | { readonly kind: 'declined' }
  | { readonly kind: 'expired' }
  /** The partner says it paid: the reserve may not be released past that. */
  | { readonly kind: 'signed_paid' }
  | { readonly kind: 'ended_on_chain' };

/** Chain mode: the claim can end while the family is being asked. */
export interface EndingWatch {
  /** Wait before check number `polls`. */
  pollMs(polls: number): number;
  /** True once the claim ended with nothing captured. */
  ended(): Promise<boolean>;
}

/** What an accepted `reconfirm` waits for: the workflow recording it, or failing to. */
interface Recording {
  done: boolean;
  error: string | null;
}

/** The rate in an Update argument, which is untrusted and may have any shape. */
const rateOf = (input: unknown): string | null =>
  typeof input === 'object' &&
  input !== null &&
  'ratePaisePerUsdc' in input &&
  typeof input.ratePaisePerUsdc === 'string'
    ? input.ratePaisePerUsdc
    : null;

/** Registers the handlers. Both are refused or ignored unless `wait` is running. */
export function createHold() {
  /** The rate the family is being asked about; null while nothing is held. */
  let shownRate: string | null = null;
  let decision: HoldDecision | null = null;
  let recording: Recording | null = null;
  const finishRecording = (error: string | null): void => {
    if (recording !== null) Object.assign(recording, { done: true, error });
    recording = null;
  };

  const decide = (made: HoldDecision): void => {
    decision = made;
    shownRate = null;
  };

  setHandler(
    reconfirmUpdate,
    async ({ ratePaisePerUsdc }) => {
      const own: Recording = { done: false, error: null };
      recording = own;
      decide({ kind: 'reconfirmed', ratePaisePerUsdc });
      await condition(() => own.done);
      if (own.error !== null) throw ApplicationFailure.nonRetryable(own.error);
    },
    {
      validator: (input: unknown) => {
        const rate = rateOf(input);
        if (rate === null) {
          throw ApplicationFailure.nonRetryable('reconfirm needs { ratePaisePerUsdc: string }');
        }
        if (shownRate === null) throw ApplicationFailure.nonRetryable('the claim is not held');
        if (rate !== shownRate) {
          throw ApplicationFailure.nonRetryable(`rate changed: the current rate is ${shownRate}`);
        }
      },
    },
  );
  setHandler(declineSignal, () => {
    if (shownRate !== null) decide({ kind: 'declined' });
  });

  return {
    /** Lets the accepted `reconfirm` resolve, or fail with `error`. */
    finishRecording,

    /** Holds until the family answers, `endsAtMs` passes, the partner says it paid or `watch` ends it. */
    async wait(
      rate: string,
      endsAtMs: number,
      paid: () => boolean,
      watch: EndingWatch | null,
    ): Promise<HoldDecision> {
      decision = null;
      shownRate = rate;
      let ended = false;
      for (let polls = 0; !ended; polls += 1) {
        const remainingMs = endsAtMs - Date.now();
        if (remainingMs <= 0) break;
        const napMs = watch ? Math.min(watch.pollMs(polls), remainingMs) : remainingMs;
        const answered = await condition(() => decision !== null || paid(), napMs);
        if (answered || !watch) break;
        ended = await watch.ended();
      }
      shownRate = null;
      // Checked first: it outranks an answer or an expiry that arrived with it.
      if (paid()) {
        finishRecording('the partner reports a payout; the claim needs a human');
        return { kind: 'signed_paid' };
      }
      if (ended) {
        finishRecording('the claim has ended on chain');
        return { kind: 'ended_on_chain' };
      }
      return decision ?? { kind: 'expired' };
    },
  };
}
