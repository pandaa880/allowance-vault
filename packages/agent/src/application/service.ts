import type { MemberInput } from '../domain/member.js';
import { listClaims } from './claim-list.js';
import { resume, startByHand } from './payout-starts.js';
import type { AgentServiceDeps } from './ports.js';
import { approve, propose, receipt, reject, sweep } from './proposals.js';
import { saveMember, saveSettings, type SettingsInput } from './settings.js';

export function createAgentService(deps: AgentServiceDeps) {
  return {
    propose: (input: Parameters<typeof propose>[1]) => propose(deps, input),
    approve: (senderId: string, proposalId: string, decisionId: string) =>
      approve(deps, senderId, proposalId, decisionId),
    reject: (senderId: string, proposalId: string) => reject(deps, senderId, proposalId),
    sweep: (senderId: string) => sweep(deps, senderId),
    resume: (senderId: string) => resume(deps, senderId),
    startByHand: (senderId: string, proposalId: string) => startByHand(deps, senderId, proposalId),
    saveSettings: (senderId: string, settings: SettingsInput) =>
      saveSettings(deps, senderId, settings),
    saveMember: (senderId: string, member: MemberInput) => saveMember(deps, senderId, member),
    receipt: (senderId: string, proposalId: string) => receipt(deps, senderId, proposalId),
    listClaims: (senderId: string) => listClaims(deps, senderId),
  };
}

export type AgentService = ReturnType<typeof createAgentService>;
