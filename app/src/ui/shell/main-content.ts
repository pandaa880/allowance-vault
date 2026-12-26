export const MAIN_CONTENT_ID = 'main';

/** Gives keyboard and screen reader users a place to stand when the control they used is gone. */
export const focusMainContent = (): void => {
  document.getElementById(MAIN_CONTENT_ID)?.focus({ preventScroll: true });
};
