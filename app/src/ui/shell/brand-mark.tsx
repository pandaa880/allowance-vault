import { Link } from '@tanstack/react-router';

import styles from './brand-mark.module.css';

export function BrandMark() {
  return (
    <Link to="/" className={styles.mark}>
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
        <rect className={styles.ground} width="22" height="22" rx="7" />
        <path className={styles.received} d="M5 5h5v5H5zM12 12h5v5h-5z" />
        <path className={styles.waiting} d="M12 5h5v5h-5z" />
      </svg>
      Family allowance
    </Link>
  );
}
