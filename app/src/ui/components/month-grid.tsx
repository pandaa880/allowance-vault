import { classNames } from './class-names';
import styles from './month-grid.module.css';

const CELLS = Array.from({ length: 40 }, (_, index) => index);

type MonthGridProps = { readonly received: number; readonly waiting: number };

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
