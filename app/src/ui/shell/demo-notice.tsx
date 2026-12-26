import { FlaskIcon } from '@phosphor-icons/react/dist/csr/Flask';
import { Link } from '@tanstack/react-router';

import styles from './demo-notice.module.css';

/** On every page: what this is not (ADR 0020). */
export function DemoNotice() {
  return (
    <aside className={styles.notice} aria-label="About this demo">
      <FlaskIcon className={styles.icon} aria-hidden="true" />
      <p className={styles.text}>
        Demo on Solana devnet. Test dollars and short waits, not a real money service.
      </p>
      <Link to="/about" className={styles.link}>
        About
      </Link>
    </aside>
  );
}
