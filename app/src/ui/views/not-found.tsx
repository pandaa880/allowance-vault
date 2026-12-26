import { CompassIcon } from '@phosphor-icons/react/dist/csr/Compass';

import { ButtonLink } from '../components/button';
import { EmptyState } from '../components/empty-state';
import { Narrow } from '../components/narrow';
import { ViewHeader } from './view-header';

export function NotFound() {
  return (
    <Narrow>
      <ViewHeader title="Page not found" />
      <EmptyState icon={CompassIcon} title="Nothing lives at this address">
        <ButtonLink variant="primary" to="/">
          Go to the start
        </ButtonLink>
      </EmptyState>
    </Narrow>
  );
}
