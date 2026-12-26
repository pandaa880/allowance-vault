import { createRootRoute, HeadContent, Outlet, Scripts } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import '../ui/styles/global.css';
import { householdStore } from '../composition/household-store';
import { HouseholdProvider } from '../ui/household/household-context';
import { AppShell } from '../ui/shell/app-shell';

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { name: 'color-scheme', content: 'light' },
      { title: 'Family allowance' },
    ],
    links: [{ rel: 'icon', type: 'image/svg+xml', href: '/icon.svg' }],
  }),
  shellComponent: RootDocument,
  component: Root,
});

function RootDocument({ children }: { readonly children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function Root() {
  return (
    <HouseholdProvider store={householdStore}>
      <AppShell>
        <Outlet />
      </AppShell>
    </HouseholdProvider>
  );
}
