import { createFileRoute } from '@tanstack/react-router';

import { WelcomeView } from '../ui/views/welcome';

export const Route = createFileRoute('/')({
  component: WelcomeView,
});
