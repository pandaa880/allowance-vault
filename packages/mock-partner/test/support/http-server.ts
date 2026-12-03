import {
  createMockPartner,
  serveMockPartner,
  type MockPartnerConfig,
  type MockPartnerHandle,
} from '../../src/index.js';

export interface StartedTestPartner {
  readonly partner: MockPartnerHandle;
  readonly baseUrl: string;
  close(): Promise<void>;
}

/** A fresh mock partner served on a free loopback port. */
export async function startTestPartner(config: MockPartnerConfig): Promise<StartedTestPartner> {
  const partner = createMockPartner(config);
  const served = await serveMockPartner(partner);
  return { partner, baseUrl: served.baseUrl, close: () => served.close() };
}
