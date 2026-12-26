import type { Icon } from '@phosphor-icons/react/dist/lib/types';
import type { ReactNode } from 'react';

import styles from './note.module.css';

type NoteProps = { readonly icon: Icon; readonly title: string; readonly children: ReactNode };

/** One thing to know before going on, next to the action it is about. */
export function Note({ icon: IconComponent, title, children }: NoteProps) {
  return (
    <div className={styles.note}>
      <IconComponent className={styles.icon} aria-hidden="true" />
      <div>
        <strong className={styles.title}>{title}</strong>
        <p>{children}</p>
      </div>
    </div>
  );
}
