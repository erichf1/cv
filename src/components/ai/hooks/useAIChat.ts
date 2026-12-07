import { useChatThread } from '../../../hooks/useChatThread';
import type { AIConfig, ChatOwnerType, ChatPanel, PromptSettings, SamplerSettings } from '../../../db/characterTypes';
import type { ChatActionIdentity } from '../../../db/chatRunTypes';
import { resolveContextAtCallTime } from '../../../services/OrionSessionRunner';

export { ASSISTANT_TURN_START_DELAY_MS, resolveContextAtCallTime } from '../../../services/OrionSessionRunner';

export interface UseAIChatOptions {
  aiConfig: AIConfig;
  samplerSettings: SamplerSettings;
  promptSettings: PromptSettings;
  enableStreaming: boolean;
  showReasoning: boolean;
  getContextContent?: (entryIds: string[]) => Promise<string[]>;
  contextEntryIds: string[];
  customContextIncluded?: boolean;
  chatOwnerType: ChatOwnerType;
  chatOwnerId: string;
  chatPanel?: ChatPanel;
  durable?: boolean;
}

export function useAIChat(options: UseAIChatOptions) {
  const { thread, snapshot } = useChatThread(options.chatOwnerType, options.chatOwnerId, options.chatPanel ?? 'orion', options.durable);
  const expectedAction = snapshot.actionIdentity;
  const expectedTail = snapshot.chatHistory.at(-1)?.id;
  const inputs = {
    aiConfig: { ...options.aiConfig, enableStreaming: options.enableStreaming, showReasoning: options.showReasoning },
    samplerSettings: options.samplerSettings,
    promptSettings: options.promptSettings,
    orionContext: { sectionIds: options.contextEntryIds, customContextIncluded: options.customContextIncluded ?? false },
    readOrionContext: () => resolveContextAtCallTime(options.getContextContent, [...options.contextEntryIds], options.customContextIncluded),
  };
  return {
    ...snapshot,
    isAIConfigured: !!options.aiConfig.modelId?.trim(),
    handleAsk: (question: string, beforeSend?: () => void, replaceId?: string | null, tail?: string, action?: ChatActionIdentity) =>
      thread.submit(inputs, question, { beforeSend, replaceId, expectedTail: tail, expectedAction: action ?? expectedAction }),
    handleRegenerate: async () => { await thread.submit(inputs, '', { regenerate: true, expectedAction, expectedTail }); },
    handleRetry: async () => { await thread.submit(inputs, '', { retry: true, expectedAction, expectedTail, expectedRunId: snapshot.run?.id }); },
    handleNewChat: thread.handleNewChat,
    prepareNewChat: thread.prepareNewChat,
    handleDeleteMessage: thread.handleDeleteMessage,
    handleAbort: thread.handleAbort,
    clearError: thread.clearError,
    handleLoadOlder: thread.handleLoadOlder,
  };
}

export type UseAIChatReturn = ReturnType<typeof useAIChat>;
export default useAIChat;
