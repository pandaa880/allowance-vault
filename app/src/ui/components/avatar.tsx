import type { Role } from '../../domain/household';
import styles from './avatar.module.css';
import { classNames } from './class-names';

const SIZE = 8;
/** A 4 × 4 Bayer matrix: the order in which a dither fills its cells. */
const THRESHOLDS = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const LEVELS = 16;
const SLOPE = 1.4;
const SPAN = 17.5;

const isLit = (x: number, y: number): boolean => {
  const threshold = THRESHOLDS[(y % 4) * 4 + (x % 4)] ?? LEVELS;
  return ((x + y * SLOPE) / SPAN) * LEVELS > threshold;
};

const LIT_CELLS = Array.from({ length: SIZE * SIZE }, (_, index) => ({
  x: index % SIZE,
  y: Math.floor(index / SIZE),
})).filter(({ x, y }) => isLit(x, y));

const PATTERN = LIT_CELLS.map(({ x, y }) => `M${x} ${y}h1v1h-1z`).join('');

type AvatarProps = { readonly of: Role | 'audit'; readonly size?: 'small' | 'medium' | 'large' };

/** Always next to the name it stands for, so assistive technology skips it. */
export function Avatar({ of, size = 'small' }: AvatarProps) {
  return (
    <svg
      className={classNames(styles.avatar, styles[size], styles[of])}
      viewBox={`0 0 ${SIZE} ${SIZE}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      <rect className={styles.ground} width={SIZE} height={SIZE} />
      <path className={styles.light} d={PATTERN} />
    </svg>
  );
}
