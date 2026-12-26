import type { Address } from '@solana/kit';

/** The people of the demo who hold a key. Audit is a view, not a person. */
export const ROLES = ['sender', 'family', 'guardian'] as const;
export type Role = (typeof ROLES)[number];

export type Household = Readonly<Record<Role, Address>>;

/** Fixed demo names: nothing about a real person is ever asked for. */
export const PERSON_NAMES = {
  sender: 'Rohan',
  family: 'Meera',
  guardian: 'Kavita',
} as const satisfies Record<Role, string>;
