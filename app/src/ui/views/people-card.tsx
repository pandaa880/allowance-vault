import { shortAddress } from '../../domain/address';
import { PERSON_NAMES, ROLES, type Household } from '../../domain/household';
import { Avatar } from '../components/avatar';
import styles from './people-card.module.css';

const ROLE_LABELS = { sender: 'Sender', family: 'Family', guardian: 'Guardian' } as const;

export function PeopleCard({ household }: { readonly household: Household }) {
  return (
    <section className={styles.card} aria-labelledby="people">
      <h2 id="people">People</h2>
      <ul>
        {ROLES.map((role) => (
          <li key={role} className={styles.person}>
            <Avatar of={role} />
            <span>
              <span className={styles.name}>{PERSON_NAMES[role]}</span>
              <span className={styles.role}>{ROLE_LABELS[role]}</span>
            </span>
            <code className={styles.address} title={household[role]}>
              {shortAddress(household[role])}
            </code>
          </li>
        ))}
      </ul>
      <p className={styles.note}>Their keys were made in this browser and stay in it.</p>
    </section>
  );
}
