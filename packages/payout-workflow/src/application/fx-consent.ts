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
  | { readonly kind: 'expired' };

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

  const decide = (made: HoldDecision): void => {
    decision = made;
    shownRate = null;
  };

  setHandler(
    reconfirmUpdate,
    ({ ratePaisePerUsdc }) => decide({ kind: 'reconfirmed', ratePaisePerUsdc }),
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
    /** Holds until the family answers or `endsAtMs` passes. */
    async wait(rate: string, endsAtMs: number): Promise<HoldDecision> {
      decision = null;
      shownRate = rate;
      const remainingMs = endsAtMs - Date.now();
      if (remainingMs > 0) await condition(() => decision !== null, remainingMs);
      shownRate = null;
      return decision ?? { kind: 'expired' };
    },
  };
}
