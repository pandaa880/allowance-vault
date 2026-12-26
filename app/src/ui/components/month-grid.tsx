import { classNames } from './class-names';
import styles from './month-grid.module.css';

const CELLS = Array.from({ length: 40 }, (_, index) => index);

type MonthGridProps = { readonly received: number; readonly waiting: number };

const KEY = [
  { label: 'Received', colour: styles.received },
  { label: 'Waiting', colour: styles.waiting },
  { label: 'Left', colour: undefined },
] as const;

/** What the colours of the squares mean. */
export function MonthGridKey() {
  return (
    <ul className={styles.key}>
      {KEY.map(({ label, colour }) => (
        <li key={label}>
          <span className={classNames(styles.cell, styles.sample, colour)} aria-hidden="true" />
          {label}
        </li>
      ))}
    </ul>
  );
}

/** A month's limit as forty squares. The figures belong in text next to it. */
export function MonthGrid({ received, waiting }: MonthGridProps) {
  return (
    <div className={styles.grid} aria-hidden="true">
      {CELLS.map((cell) => (
        <span
          key={cell}
          className={classNames(
            styles.cell,
            cell < received && styles.received,
            cell >= received && cell < received + waiting && styles.waiting,
          )}
        />
      ))}
    </div>
  );
}
