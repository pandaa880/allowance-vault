import { HandCoinsIcon } from '@phosphor-icons/react/dist/csr/HandCoins';

import { PERSON_NAMES } from '../../domain/household';
import { EmptyState } from '../components/empty-state';
import { HouseholdGate } from '../household/household-gate';
import { ViewHeader } from './view-header';

export function FamilyView() {
  return (
    <>
      <ViewHeader title={`Hello, ${PERSON_NAMES.family}`} person="family" />
      <HouseholdGate>
        {() => (
          <EmptyState icon={HandCoinsIcon} title="No allowance yet">
            <p>Once {PERSON_NAMES.sender} sets one up, you can ask for money here.</p>
          </EmptyState>
        )}
      </HouseholdGate>
    </>
  );
}
