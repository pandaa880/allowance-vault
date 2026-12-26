import type { ReactNode } from 'react';

import { HouseholdAnnouncement } from '../household/household-announcement';
import styles from './app-shell.module.css';
import { BrandMark } from './brand-mark';
import { DemoNotice } from './demo-notice';
import { MAIN_CONTENT_ID } from './main-content';
import { useFocusAfterNavigation } from './use-focus-after-navigation';
import { ViewNavigation } from './view-navigation';

export function AppShell({ children }: { readonly children: ReactNode }) {
  useFocusAfterNavigation();
  return (
    <div className={styles.shell}>
      <a className={styles.skip} href={`#${MAIN_CONTENT_ID}`}>
        Skip to content
      </a>
      <header className={styles.side}>
        <BrandMark />
        <ViewNavigation />
      </header>
      <div className={styles.page}>
        <DemoNotice />
        <HouseholdAnnouncement />
        <main id={MAIN_CONTENT_ID} tabIndex={-1} className={styles.main}>
          {children}
        </main>
      </div>
    </div>
  );
}
