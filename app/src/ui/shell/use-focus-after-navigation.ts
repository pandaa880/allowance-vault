import { useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';

import { focusMainContent } from './main-content';

/** Moves focus to the new page's content, so keyboard and screen reader users start there. */
export function useFocusAfterNavigation(): void {
  const router = useRouter();

  useEffect(
    () =>
      router.subscribe('onRendered', ({ fromLocation, pathChanged }) => {
        if (fromLocation && pathChanged) focusMainContent();
      }),
    [router],
  );
}
