import { useNavigate } from '@tanstack/react-router';

import { Button, ButtonLink } from '../components/button';
import { focusMainContent } from '../shell/main-content';
import { useHouseholdActions, useHouseholdStatus } from './household-context';

/** The one main action of a visitor without keys. An unsupported browser has none. */
export function StartDemo() {
  const status = useHouseholdStatus();
  const { create, retry } = useHouseholdActions();
  const navigate = useNavigate();

  // Both buttons disappear while their work runs, so the focus moves on first.
  const start = () => {
    create();
    focusMainContent();
    // The sender's page shows the progress, and the failure if there is one.
    void navigate({ to: '/sender' });
  };

  const tryAgain = () => {
    retry();
    focusMainContent();
  };

  switch (status) {
    case 'opening':
    case 'creating':
      return (
        <Button variant="primary" disabled>
          Try it with test money
        </Button>
      );
    case 'absent':
      return (
        <Button variant="primary" onClick={start}>
          Try it with test money
        </Button>
      );
    case 'ready':
      return (
        <ButtonLink variant="primary" to="/sender">
          Continue the demo
        </ButtonLink>
      );
    case 'openFailed':
    case 'createFailed':
      return (
        <Button variant="primary" onClick={tryAgain}>
          Try again
        </Button>
      );
    case 'unsupported':
      return null;
    default:
      return status satisfies never;
  }
}
