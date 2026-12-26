import type { Role } from '../../domain/household';

export const ROLE_LABELS = {
  sender: 'Sender',
  family: 'Family',
  guardian: 'Guardian',
} as const satisfies Record<Role, string>;
