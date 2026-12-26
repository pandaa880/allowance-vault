import { useNavigate } from '@tanstack/react-router';

import { Button, ButtonLink } from '../components/button';
import { useHouseholdActions, useHouseholdStatus } from './household-context';

/** The one main action of a visitor without keys. */
export function StartDemo() {
  const status = useHouseholdStatus();
  const { create, retry } = useHouseholdActions();
  const navigate = useNavigate();

  const start = () => {
    create();
    // The sender's page shows the progress, and the failure if there is one.
    void navigate({ to: '/sender' });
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
        <Button variant="primary" onClick={retry}>
          Try again
        </Button>
      );
    case 'unsupported':
      return <UnsupportedBrowser />;
    default:
      return status satisfies never;
  }
}

function UnsupportedBrowser() {
  return (
    <p role="alert">
      This browser cannot keep the demo’s keys safely. A current version of Chrome, Firefox or
      Safari can, outside private browsing.
    </p>
  );
}
