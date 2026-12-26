import { createFileRoute } from '@tanstack/react-router';

import { FamilyView } from '../ui/views/family';

export const Route = createFileRoute('/family')({
  head: () => ({ meta: [{ title: 'Family · Family allowance' }] }),
  component: FamilyView,
});
