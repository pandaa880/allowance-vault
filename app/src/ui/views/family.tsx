import { HandCoinsIcon } from '@phosphor-icons/react/dist/csr/HandCoins';

import { PERSON_NAMES } from '../../domain/household';
import { ButtonLink } from '../components/button';
import { EmptyState } from '../components/empty-state';
import { Narrow } from '../components/narrow';
import { HouseholdGate } from '../household/household-gate';
import { ViewHeader } from './view-header';

export function FamilyView() {
  return (
    <Narrow>
      <ViewHeader title={`Hello, ${PERSON_NAMES.family}`} person="family" />
      <HouseholdGate>
        {() => (
          <EmptyState icon={HandCoinsIcon} title="No allowance yet">
            <p>Once {PERSON_NAMES.sender} sets one up, you can ask for money here.</p>
            <ButtonLink to="/sender">Open {PERSON_NAMES.sender}’s view</ButtonLink>
          </EmptyState>
        )}
      </HouseholdGate>
    </Narrow>
  );
}
