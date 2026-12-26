import type { Household } from '../domain/household';

/** Demo keys on this device. Callers see addresses; the keys never leave the adapter. */
export interface HouseholdStore {
  /** Whether this browser can keep keys that scripts cannot copy. */
  isSupported(): Promise<boolean>;
  open(): Promise<Household | undefined>;
  /** Makes the three keys, or returns the household that is already there. */
  create(): Promise<Household>;
}
