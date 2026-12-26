import { Link } from '@tanstack/react-router';

import { PERSON_NAMES } from '../../domain/household';
import { Avatar } from '../components/avatar';
import { useHousehold } from '../household/household-context';
import styles from './view-navigation.module.css';

const VIEWS = [
  { to: '/sender', avatar: 'sender', name: PERSON_NAMES.sender, detail: 'Sender' },
  { to: '/family', avatar: 'family', name: PERSON_NAMES.family, detail: 'Family' },
  { to: '/guardian', avatar: 'guardian', name: PERSON_NAMES.guardian, detail: 'Guardian' },
  { to: '/audit', avatar: 'audit', name: 'Audit', detail: 'The full record' },
] as const;

/** The role switcher: one person can play everybody (ADR 0020). */
export function ViewNavigation() {
  if (!useHousehold()) return null;
  return (
    <nav className={styles.navigation} aria-label="Views">
      <ul className={styles.list}>
        {VIEWS.map(({ to, avatar, name, detail }) => (
          <li key={to}>
            <Link to={to} className={styles.view}>
              <Avatar of={avatar} />
              <span>
                <span className={styles.name}>{name}</span>
                <span className={styles.detail}>{detail}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
