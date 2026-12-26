import type { Role } from '../../domain/household';
import { PERSON_NAMES } from '../../domain/household';
import { Avatar } from '../components/avatar';
import { MonthGrid, MonthGridKey } from '../components/month-grid';
import { DemoEntry } from '../household/demo-entry';
import styles from './welcome.module.css';

const PARTS: readonly { readonly role: Role; readonly does: string }[] = [
  { role: 'sender', does: 'sends' },
  { role: 'guardian', does: 'approves' },
  { role: 'family', does: 'receives' },
];

export function WelcomeView() {
  return (
    <div className={styles.welcome}>
      <div className={styles.pitch}>
        <h1>An allowance for family, with rules you both can see</h1>
        <p>
          Set a monthly limit. Family asks when they need money. Someone you trust approves the
          large requests.
        </p>
        <DemoEntry />
      </div>
      <div className={styles.picture}>
        <ul className={styles.people}>
          {PARTS.map(({ role, does }) => (
            <li key={role}>
              <Avatar of={role} size="large" />
              <span>
                {PERSON_NAMES[role]} <span className={styles.does}>{does}</span>
              </span>
            </li>
          ))}
        </ul>
        <div className={styles.month}>
          <p>One month’s limit</p>
          <MonthGrid received={14} waiting={7} />
          <MonthGridKey />
        </div>
      </div>
    </div>
  );
}
