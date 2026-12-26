import { createFileRoute } from '@tanstack/react-router';

import { GuardianView } from '../ui/views/guardian';

export const Route = createFileRoute('/guardian')({
  head: () => ({ meta: [{ title: 'Guardian · Family allowance' }] }),
  component: GuardianView,
});
