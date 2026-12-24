/** A proposal with no decision is `received`; otherwise its state is its newest decision. */
export const DECISION_STATES = ['awaiting_approval', 'permitted', 'denied', 'closed'] as const;
export type DecisionState = (typeof DECISION_STATES)[number];

/** Nothing may follow one of these. */
export const FINAL_STATES = ['permitted', 'denied', 'closed'] as const;

/** `valid`: the strict schema accepted it. `invalid`: complete but wrong. `failed`: no answer. */
export const ATTEMPT_OUTCOMES = ['valid', 'invalid', 'failed'] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];
