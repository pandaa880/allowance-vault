export const ROUTES = ['WALLET', 'PARTNER'] as const;
export type Route = (typeof ROUTES)[number];
