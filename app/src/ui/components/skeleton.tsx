import styles from './skeleton.module.css';

export function Skeleton({ label }: { readonly label: string }) {
  return (
    <div className={styles.skeleton}>
      <span className="visually-hidden">{label}</span>
      <div className={styles.block} />
      <div className={styles.line} />
      <div className={styles.line} />
    </div>
  );
}
