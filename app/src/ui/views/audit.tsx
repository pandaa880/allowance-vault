import { ListBulletsIcon } from '@phosphor-icons/react/dist/csr/ListBullets';

import { EmptyState } from '../components/empty-state';
import { HouseholdGate } from '../household/household-gate';
import { ViewHeader } from './view-header';

export function AuditView() {
  return (
    <>
      <ViewHeader title="Everything that happened" />
      <HouseholdGate>
        {() => (
          <EmptyState icon={ListBulletsIcon} title="Nothing here yet">
            <p>Every payment, request and change of rules will be listed here.</p>
          </EmptyState>
        )}
      </HouseholdGate>
    </>
  );
}
