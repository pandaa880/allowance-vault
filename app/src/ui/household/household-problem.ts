import type { HouseholdStatus } from './household-context';

export type HouseholdProblem = { readonly title: string; readonly reason: string };

/** What stops the demo in this browser, in words for the person in front of it. */
export const householdProblem = (status: HouseholdStatus): HouseholdProblem | undefined => {
  switch (status) {
    case 'openFailed':
      return {
        title: 'The demo could not be opened',
        reason: 'This browser did not let us read what it saved. Nothing was changed.',
      };
    case 'createFailed':
      return {
        title: 'The demo could not start',
        reason:
          'This browser did not save the demo’s keys. If trying again does not help, use another browser.',
      };
    case 'unsupported':
      return {
        title: 'This browser cannot run the demo',
        reason:
          'It cannot keep the demo’s keys safely. A current version of Chrome, Firefox or Safari can, outside private browsing.',
      };
    case 'opening':
    case 'absent':
    case 'creating':
    case 'ready':
      return undefined;
    default:
      return status satisfies never;
  }
};
