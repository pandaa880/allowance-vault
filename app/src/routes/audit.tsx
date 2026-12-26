import { createFileRoute } from '@tanstack/react-router';

import { AuditView } from '../ui/views/audit';

export const Route = createFileRoute('/audit')({
  head: () => ({ meta: [{ title: 'Audit · Family allowance' }] }),
  component: AuditView,
});
