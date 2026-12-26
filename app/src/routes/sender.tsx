import { createFileRoute } from '@tanstack/react-router';

import { SenderView } from '../ui/views/sender';

export const Route = createFileRoute('/sender')({
  head: () => ({ meta: [{ title: 'Sender · Family allowance' }] }),
  component: SenderView,
});
