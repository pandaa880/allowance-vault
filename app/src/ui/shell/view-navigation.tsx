import { Link } from '@tanstack/react-router';

import { PERSON_NAMES, ROLES } from '../../domain/household';
import { Avatar } from '../components/avatar';
import { classNames } from '../components/class-names';
import { useHousehold } from '../household/household-context';
import { ROLE_LABELS } from '../household/role-labels';
import styles from './view-navigation.module.css';

const VIEWS = [
  ...ROLES.map((role) => ({
    to: `/${role}` as const,
    avatar: role,
    name: PERSON_NAMES[role],
    detail: ROLE_LABELS[role],
    onPhone: 'detail' as const,
  })),
  {
    to: '/audit',
    avatar: 'audit',
    name: 'Audit',
    detail: 'The full record',
    onPhone: 'name',
  },
] as const;

/** The role switcher: one person can play everybody (ADR 0020). */
export function ViewNavigation() {
  if (!useHousehold()) return null;
  return (
    <nav className={styles.navigation} aria-label="Views">
      <ul className={styles.list}>
        {VIEWS.map(({ to, avatar, name, detail, onPhone }) => (
          <li key={to}>
            <Link to={to} className={styles.view}>
              <Avatar of={avatar} />
              <span>
                <span className={classNames(styles.name, onPhone === 'detail' && styles.wideOnly)}>
                  {name}
                </span>{' '}
                <span className={classNames(styles.detail, onPhone === 'name' && styles.wideOnly)}>
                  {detail}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
