import { assign, fromPromise, setup } from 'xstate';

import type { Household } from '../domain/household';
import type { HouseholdStore } from './ports';

type StoreInput = { readonly store: HouseholdStore };
type OpenResult =
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'found'; readonly household: Household };

const openHousehold = fromPromise<OpenResult, StoreInput>(async ({ input: { store } }) => {
  if (!(await store.isSupported())) return { kind: 'unsupported' };
  const household = await store.open();
  return household ? { kind: 'found', household } : { kind: 'absent' };
});

/** A browser database can hang without an error, for example behind another tab. */
export const STEP_TIMEOUT_MS = 10_000;

const createHousehold = fromPromise<Household, StoreInput>(({ input }) => input.store.create());

/**
 * Whether this browser holds the demo's keys.
 *
 * The two failures stay apart because their retries differ: one reads again, the other makes keys.
 */
export const householdMachine = setup({
  // Type-only: XState reads these for inference and never at run time.
  /* oxlint-disable typescript/no-unsafe-type-assertion */
  types: {
    input: {} as StoreInput,
    context: {} as StoreInput & { readonly household: Household | undefined },
    events: {} as { readonly type: 'create' } | { readonly type: 'retry' },
  },
  /* oxlint-enable typescript/no-unsafe-type-assertion */
  actors: { openHousehold, createHousehold },
}).createMachine({
  id: 'household',
  context: ({ input }) => ({ store: input.store, household: undefined }),
  initial: 'opening',
  states: {
    opening: {
      invoke: {
        src: 'openHousehold',
        input: ({ context }) => ({ store: context.store }),
        onDone: [
          {
            guard: ({ event }) => event.output.kind === 'found',
            target: 'ready',
            actions: assign({
              household: ({ event }) =>
                event.output.kind === 'found' ? event.output.household : undefined,
            }),
          },
          { guard: ({ event }) => event.output.kind === 'unsupported', target: 'unsupported' },
          { target: 'absent' },
        ],
        onError: 'openFailed',
      },
      after: { [STEP_TIMEOUT_MS]: 'openFailed' },
    },
    absent: { on: { create: 'creating' } },
    creating: {
      invoke: {
        src: 'createHousehold',
        input: ({ context }) => ({ store: context.store }),
        onDone: {
          target: 'ready',
          actions: assign({ household: ({ event }) => event.output }),
        },
        onError: 'createFailed',
      },
      // A create that finishes late is harmless: the next one returns the same keys.
      after: { [STEP_TIMEOUT_MS]: 'createFailed' },
    },
    openFailed: { on: { retry: 'opening' } },
    createFailed: { on: { retry: 'creating' } },
    unsupported: { type: 'final' },
    ready: { type: 'final' },
  },
});
