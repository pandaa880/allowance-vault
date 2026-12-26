import type { HouseholdStore } from '../application/ports';
import { indexedDbHouseholdStore } from '../infrastructure/browser/indexed-db-household-store';

/** The one place that picks the adapter behind the port. */
export const householdStore: HouseholdStore = indexedDbHouseholdStore;
