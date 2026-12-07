import { useSyncExternalStore } from 'react';
import { chatRunIsActive, type ChatRunThread } from '../../db/chatRunTypes';
import { agentSessionService } from '../session/AgentSessionService';

export function useChatActivity() {
  return useSyncExternalStore(agentSessionService.subscribeActivity, agentSessionService.getActivity, agentSessionService.getActivity);
}

export function useAgentActivity(ownerType: ChatRunThread['ownerType'], ownerId: string | undefined) {
  const runs = useChatActivity();
  return runs.some((row) => row.ownerType === ownerType && row.ownerId === ownerId && row.panel === 'agent' && chatRunIsActive(row));
}

export interface ChatWorkspaceIntent {
  ownerId: string;
  panel: ChatRunThread['panel'];
  acknowledge: () => void;
}
