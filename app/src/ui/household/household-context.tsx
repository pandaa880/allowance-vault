import { createActorContext } from '@xstate/react';
import type { ReactNode } from 'react';
import type { StateValueFrom } from 'xstate';

import { householdMachine } from '../../application/household-machine';
import type { HouseholdStore } from '../../application/ports';

const HouseholdActor = createActorContext(householdMachine);

type HouseholdProviderProps = { readonly store: HouseholdStore; readonly children: ReactNode };

export function HouseholdProvider({ store, children }: HouseholdProviderProps) {
  return (
    <HouseholdActor.Provider options={{ input: { store } }}>{children}</HouseholdActor.Provider>
  );
}

export type HouseholdStatus = StateValueFrom<typeof householdMachine>;

export const useHouseholdStatus = (): HouseholdStatus =>
  HouseholdActor.useSelector((state) => state.value);

/** The three addresses, once this browser holds their keys. */
export const useHousehold = () => HouseholdActor.useSelector((state) => state.context.household);

export function useHouseholdActions() {
  const actor = HouseholdActor.useActorRef();
  return {
    create: () => actor.send({ type: 'create' }),
    retry: () => actor.send({ type: 'retry' }),
  };
}
