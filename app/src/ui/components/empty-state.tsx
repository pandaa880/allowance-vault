import type { Icon } from '@phosphor-icons/react/dist/lib/types';
import type { ReactNode } from 'react';

import styles from './empty-state.module.css';

type EmptyStateProps = {
  readonly icon: Icon;
  readonly title: string;
  readonly children: ReactNode;
};

export function EmptyState({ icon: IconComponent, title, children }: EmptyStateProps) {
  return (
    <section className={styles.empty}>
      <IconComponent className={styles.icon} aria-hidden="true" />
      <h2>{title}</h2>
      {children}
    </section>
  );
}
