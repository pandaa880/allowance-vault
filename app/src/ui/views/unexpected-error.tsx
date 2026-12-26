import { WarningCircleIcon } from '@phosphor-icons/react/dist/csr/WarningCircle';
import type { ErrorComponentProps } from '@tanstack/react-router';

import { Button } from '../components/button';
import { EmptyState } from '../components/empty-state';
import { Narrow } from '../components/narrow';
import { ViewHeader } from './view-header';

/** Never shows the error itself: later it could hold a link with a key in it. */
export function UnexpectedError({ reset }: Pick<ErrorComponentProps, 'reset'>) {
  return (
    <Narrow>
      <ViewHeader title="Something went wrong" />
      <EmptyState icon={WarningCircleIcon} title="This page could not be shown">
        <p>If trying again does not help, reload the page.</p>
        <Button variant="primary" onClick={reset}>
          Try again
        </Button>
      </EmptyState>
    </Narrow>
  );
}
