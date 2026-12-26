import type { ReactNode } from 'react';

import styles from './app-shell.module.css';
import { BrandMark } from './brand-mark';
import { DemoNotice } from './demo-notice';
import { useFocusAfterNavigation } from './use-focus-after-navigation';
import { ViewNavigation } from './view-navigation';

export function AppShell({ children }: { readonly children: ReactNode }) {
  const main = useFocusAfterNavigation<HTMLElement>();
  return (
    <div className={styles.shell}>
      <a className={styles.skip} href="#main">
        Skip to content
      </a>
      <header className={styles.side}>
        <BrandMark />
        <ViewNavigation />
      </header>
      <div className={styles.page}>
        <DemoNotice />
        <main id="main" ref={main} tabIndex={-1} className={styles.main}>
          {children}
        </main>
      </div>
    </div>
  );
}
