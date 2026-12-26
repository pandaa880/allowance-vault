import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle';

import { PERSON_NAMES } from '../../domain/household';
import { ButtonLink } from '../components/button';
import { EmptyState } from '../components/empty-state';
import { Narrow } from '../components/narrow';
import { HouseholdGate } from '../household/household-gate';
import { ViewHeader } from './view-header';

export function GuardianView() {
  return (
    <Narrow>
      <ViewHeader title={`Hello, ${PERSON_NAMES.guardian}`} person="guardian" />
      <HouseholdGate>
        {() => (
          <EmptyState icon={CheckCircleIcon} title="Nothing to approve">
            <p>Once {PERSON_NAMES.sender} sets up an allowance, large requests come to you.</p>
            <ButtonLink to="/sender">Open {PERSON_NAMES.sender}’s view</ButtonLink>
          </EmptyState>
        )}
      </HouseholdGate>
    </Narrow>
  );
}
