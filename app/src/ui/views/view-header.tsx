import type { Role } from '../../domain/household';
import { Avatar } from '../components/avatar';
import styles from './view-header.module.css';

type ViewHeaderProps = { readonly title: string; readonly person?: Role };

export function ViewHeader({ title, person }: ViewHeaderProps) {
  return (
    <div className={styles.header}>
      {person && <Avatar of={person} size="medium" />}
      <h1>{title}</h1>
    </div>
  );
}
