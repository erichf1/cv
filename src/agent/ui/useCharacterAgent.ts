import { useAgentSession, type UseAgentSessionOptions, type UseAgentSessionReturn } from './useAgentSession';

export type UseCharacterAgentOptions = Omit<UseAgentSessionOptions, 'chatOwnerType' | 'chatPanel'>;
export type UseCharacterAgentReturn = UseAgentSessionReturn;

export function useCharacterAgent(options: UseCharacterAgentOptions): UseCharacterAgentReturn {
  return useAgentSession({ ...options, chatOwnerType: 'character' });
}
