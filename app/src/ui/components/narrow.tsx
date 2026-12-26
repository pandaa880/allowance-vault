import type { ReactNode } from 'react';

import styles from './narrow.module.css';

/** The reading column of a page with one thing on it. Lists and tables use the full width. */
export function Narrow({ children }: { readonly children: ReactNode }) {
  return <div className={styles.narrow}>{children}</div>;
}
