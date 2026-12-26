import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle';

import { Note } from '../components/note';
import { useHouseholdStatus } from './household-context';
import { householdProblem } from './household-problem';
import { StartDemo } from './start-demo';

/** The way into the demo, with the reason when there is a problem. */
export function DemoEntry() {
  const problem = householdProblem(useHouseholdStatus());
  return (
    <>
      {problem && (
        <Note icon={WarningCircleIcon} title={problem.title}>
          {problem.reason}
        </Note>
      )}
      <StartDemo />
    </>
  );
}
