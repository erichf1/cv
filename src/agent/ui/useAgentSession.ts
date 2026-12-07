import type { ChatOwnerType, ChatPanel } from '../../db/characterTypes';
import type { ChatActionIdentity } from '../../db/chatRunTypes';
import { useChatThread } from '../../hooks/useChatThread';
import type { SessionInputs } from '../session/AgentSessionService';
import { CONTINUE_MESSAGE } from './notices';

export { clipAgentHistoryWindow } from '../session/AgentSessionService';
export { lastUserMessageIndex } from '../../components/ai/utils';

export interface UseAgentSessionOptions extends SessionInputs {
  chatOwnerType: ChatOwnerType;
  chatOwnerId: string;
  chatPanel?: ChatPanel;
}

export function useAgentSession(options: UseAgentSessionOptions) {
  const { chatOwnerType, chatOwnerId, chatPanel = 'agent' } = options;
  const { thread, snapshot } = useChatThread(chatOwnerType, chatOwnerId, chatPanel, !options.createHost);
  const expectedAction = snapshot.actionIdentity;
  const expectedTail = snapshot.chatHistory.at(-1)?.id;
  const handleAsk = (question: string, replaceId?: string | null, beforeSend?: () => void, tail?: string, action?: ChatActionIdentity) =>
    thread.submit(options, question, { replaceId, beforeSend, expectedTail: tail, expectedAction: action ?? expectedAction });
  return {
    ...snapshot,
    isAIConfigured: !!options.aiConfig.modelId?.trim(),
    handleAsk,
    handleContinue: (messageId: string) => thread.submit(options, CONTINUE_MESSAGE, { expectedTail: messageId, expectedAction }),
    handleRegenerate: async () => { await thread.submit(options, '', { regenerate: true, expectedAction, expectedTail }); },
    handleRetry: async () => { await thread.submit(options, '', { retry: true, expectedAction, expectedTail, expectedRunId: snapshot.run?.id }); },
    handleNewChat: thread.handleNewChat,
    prepareNewChat: thread.prepareNewChat,
    handleDeleteMessage: thread.handleDeleteMessage,
    handleAbort: thread.handleAbort,
    clearError: thread.clearError,
    handleLoadOlder: thread.handleLoadOlder,
    resolveReview: thread.resolveReview,
  };
}

export type UseAgentSessionReturn = ReturnType<typeof useAgentSession>;
