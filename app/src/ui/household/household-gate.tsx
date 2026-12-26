import { KeyIcon } from '@phosphor-icons/react/dist/csr/Key';
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle';
import type { ReactNode } from 'react';

import type { Household } from '../../domain/household';
import { EmptyState } from '../components/empty-state';
import { Skeleton } from '../components/skeleton';
import { useHousehold, useHouseholdStatus } from './household-context';
import { householdProblem } from './household-problem';
import { StartDemo } from './start-demo';

type HouseholdGateProps = { readonly children: (household: Household) => ReactNode };

/** Renders its content only once this browser holds the keys, and says why when it does not. */
export function HouseholdGate({ children }: HouseholdGateProps) {
  const status = useHouseholdStatus();
  const household = useHousehold();
  if (household) return children(household);

  const problem = householdProblem(status);
  if (problem) {
    return (
      <EmptyState icon={WarningCircleIcon} title={problem.title}>
        <p>{problem.reason}</p>
        <StartDemo />
      </EmptyState>
    );
  }
  if (status === 'absent') {
    return (
      <EmptyState icon={KeyIcon} title="No demo on this device yet">
        <p>Its three people live in one browser, and this one does not have them.</p>
        <StartDemo />
      </EmptyState>
    );
  }
  return (
    <Skeleton label={status === 'creating' ? 'Making three demo people' : 'Opening your demo'} />
  );
}
