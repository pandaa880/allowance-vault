import styles from './skeleton.module.css';

export function Skeleton({ label }: { readonly label: string }) {
  return (
    <output className={styles.skeleton}>
      <span className="visually-hidden">{label}</span>
      <span className={styles.block} />
      <span className={styles.line} />
      <span className={styles.line} />
    </output>
  );
}
