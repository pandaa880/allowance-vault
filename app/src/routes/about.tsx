import { createFileRoute } from '@tanstack/react-router';

import { AboutView } from '../ui/views/about';

export const Route = createFileRoute('/about')({
  head: () => ({ meta: [{ title: 'About this demo · Family allowance' }] }),
  component: AboutView,
});
