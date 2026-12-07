import { useAgentSession, type UseAgentSessionOptions, type UseAgentSessionReturn } from './useAgentSession';

export type UseLorebookAgentOptions = Omit<UseAgentSessionOptions, 'chatOwnerType' | 'chatPanel'>;
export type UseLorebookAgentReturn = UseAgentSessionReturn;

export function useLorebookAgent(options: UseLorebookAgentOptions): UseLorebookAgentReturn {
  return useAgentSession({ ...options, chatOwnerType: 'lorebook' });
}

export { lastUserMessageIndex } from '../../components/ai/utils';
