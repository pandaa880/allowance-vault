import { KeyIcon } from '@phosphor-icons/react/dist/csr/Key';
import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle';
import type { ReactNode } from 'react';

import type { Household } from '../../domain/household';
import { EmptyState } from '../components/empty-state';
import { Skeleton } from '../components/skeleton';
import { useHousehold, useHouseholdStatus } from './household-context';
import { StartDemo } from './start-demo';

type HouseholdGateProps = { readonly children: (household: Household) => ReactNode };

/** Renders its content only once this browser holds the keys, and says why when it does not. */
export function HouseholdGate({ children }: HouseholdGateProps) {
  const status = useHouseholdStatus();
  const household = useHousehold();
  if (household) return children(household);

  switch (status) {
    case 'creating':
      return <Skeleton label="Making three demo people" />;
    case 'openFailed':
      return (
        <EmptyState icon={WarningCircleIcon} title="Your demo could not be opened">
          <p>This browser did not let us read it. Nothing was changed.</p>
          <StartDemo />
        </EmptyState>
      );
    case 'createFailed':
      return (
        <EmptyState icon={WarningCircleIcon} title="The demo could not start">
          <p>This browser did not let us save the demo’s keys. Free some space and try again.</p>
          <StartDemo />
        </EmptyState>
      );
    case 'absent':
    case 'unsupported':
      return (
        <EmptyState icon={KeyIcon} title="No demo on this device yet">
          <p>Its three people live in one browser, and this one does not have them.</p>
          <StartDemo />
        </EmptyState>
      );
    case 'opening':
    case 'ready':
      return <Skeleton label="Opening your demo" />;
    default:
      return status satisfies never;
  }
}
