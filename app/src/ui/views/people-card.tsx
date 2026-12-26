import { PERSON_NAMES, ROLES, type Household } from '../../domain/household';
import { Avatar } from '../components/avatar';
import { ROLE_LABELS } from '../household/role-labels';
import styles from './people-card.module.css';

export function PeopleCard({ household }: { readonly household: Household }) {
  return (
    <section className={styles.card} aria-labelledby="people">
      <h2 id="people">People</h2>
      <ul>
        {ROLES.map((role) => (
          <li key={role} className={styles.person}>
            <Avatar of={role} />
            <span>
              <span className={styles.name}>{PERSON_NAMES[role]}</span>{' '}
              <span className={styles.role}>{ROLE_LABELS[role]}</span>
            </span>
          </li>
        ))}
      </ul>
      <p className={styles.note}>Their keys were made in this browser and stay in it.</p>
      <details>
        <summary className={styles.summary}>Addresses on the network</summary>
        <dl className={styles.addresses}>
          {ROLES.map((role) => (
            <div key={role}>
              <dt>{PERSON_NAMES[role]}</dt>
              <dd>
                <code className={styles.address}>{household[role]}</code>
              </dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}
