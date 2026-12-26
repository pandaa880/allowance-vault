import { useRouter } from '@tanstack/react-router';
import { useEffect, useRef, type RefObject } from 'react';

/** Moves focus to the new page's content, so keyboard and screen reader users start there. */
export function useFocusAfterNavigation<T extends HTMLElement>(): RefObject<T | null> {
  const router = useRouter();
  const target = useRef<T>(null);

  useEffect(
    () =>
      router.subscribe('onRendered', ({ fromLocation, pathChanged }) => {
        if (fromLocation && pathChanged) target.current?.focus({ preventScroll: true });
      }),
    [router],
  );
  return target;
}
