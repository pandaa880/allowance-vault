import { useHouseholdStatus } from './household-context';
import { householdProblem } from './household-problem';

/**
 * Tells screen readers what the page shows by changing.
 *
 * It stays on every page, because a live region that arrives together with its text is often not
 * read out.
 */
export function HouseholdAnnouncement() {
  const status = useHouseholdStatus();
  const problem = householdProblem(status);
  return (
    <output className="visually-hidden">
      {status === 'creating' && 'Making three demo people'}
      {problem && `${problem.title}. ${problem.reason}`}
    </output>
  );
}
