import { createLink } from '@tanstack/react-router';
import type { ComponentProps } from 'react';

import styles from './button.module.css';
import { classNames } from './class-names';

type Variant = 'primary' | 'quiet';

type ButtonProps = ComponentProps<'button'> & { readonly variant?: Variant };

export function Button({ variant = 'quiet', className, ...props }: ButtonProps) {
  return (
    <button
      type="button"
      className={classNames(styles.button, styles[variant], className)}
      {...props}
    />
  );
}

type AnchorProps = ComponentProps<'a'> & { readonly variant?: Variant };

function ButtonAnchor({ variant = 'quiet', className, children, ...props }: AnchorProps) {
  return (
    <a className={classNames(styles.button, styles[variant], className)} {...props}>
      {children}
    </a>
  );
}

export const ButtonLink = createLink(ButtonAnchor);
