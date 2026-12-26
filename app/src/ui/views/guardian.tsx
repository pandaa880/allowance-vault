import { CheckCircleIcon } from '@phosphor-icons/react/dist/csr/CheckCircle';

import { PERSON_NAMES } from '../../domain/household';
import { EmptyState } from '../components/empty-state';
import { HouseholdGate } from '../household/household-gate';
import { ViewHeader } from './view-header';

export function GuardianView() {
  return (
    <>
      <ViewHeader title={`Hello, ${PERSON_NAMES.guardian}`} person="guardian" />
      <HouseholdGate>
        {() => (
          <EmptyState icon={CheckCircleIcon} title="Nothing to approve">
            <p>Once {PERSON_NAMES.sender} sets up an allowance, large requests come to you.</p>
          </EmptyState>
        )}
      </HouseholdGate>
    </>
  );
}
