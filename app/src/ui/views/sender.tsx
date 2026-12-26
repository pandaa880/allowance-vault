import { HandCoinsIcon } from '@phosphor-icons/react/dist/csr/HandCoins';

import { PERSON_NAMES } from '../../domain/household';
import { EmptyState } from '../components/empty-state';
import { HouseholdGate } from '../household/household-gate';
import { PeopleCard } from './people-card';
import styles from './sender.module.css';
import { ViewHeader } from './view-header';

export function SenderView() {
  return (
    <>
      <ViewHeader title={`${PERSON_NAMES.family}’s allowance`} person="family" />
      <HouseholdGate>
        {(household) => (
          <div className={styles.columns}>
            <EmptyState icon={HandCoinsIcon} title="No allowance yet">
              <p>
                {PERSON_NAMES.sender} sets the limits and adds test money here. This part of the
                demo is still being built.
              </p>
            </EmptyState>
            <PeopleCard household={household} />
          </div>
        )}
      </HouseholdGate>
    </>
  );
}
