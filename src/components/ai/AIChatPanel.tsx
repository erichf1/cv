import type { ChatActionIdentity } from '../../db/chatRunTypes';
import React, { useCallback, useMemo } from 'react';
import type { AIChatPanelProps, ChatMessage } from './types';
import { AIChatView } from './AIChatView';
import { ChatMessage as ChatMessageComponent } from './components';
import { useAIChat, useEditLastMessage } from './hooks';
import { CHARACTER_SECTIONS } from '../../db/characterTypes';
import { useLocale } from '../../i18n';

export type { ChatMessage, AIChatPanelProps } from './types';

export function AIChatPanel({
  contextEntryIds,
  customContextIncluded = false,
  aiConfig,
  samplerSettings,
  promptSettings,
  getContextContent,
  onClose,
  headerLeading,
  headerActions,
  isMobile: _isMobile = false,
  chatOwnerType,
  chatOwnerId,
  chatPanel = 'orion',
}: AIChatPanelProps): React.ReactElement {
  const { t } = useLocale();
  void _isMobile;

  const {
    chatHistory,
    isProcessing,
    error,
    isStreaming,
    streamingContent,
    streamingReasoning,
    handleAsk,
    actionIdentity,
    handleRetry,
    run,
    handleRegenerate,
    handleNewChat,
    prepareNewChat,
    handleDeleteMessage,
    handleAbort,
    clearError,
    isHydrating,
    hasOlderMessages,
    handleLoadOlder,
  } = useAIChat({
    aiConfig,
    samplerSettings,
    promptSettings,
    enableStreaming: aiConfig.enableStreaming ?? true,
    showReasoning: aiConfig.showReasoning ?? true,
    getContextContent,
    contextEntryIds,
    customContextIncluded,
    chatOwnerType,
    chatOwnerId,
    chatPanel,
  });

  const { lastUserIndex, editingId, editingTail, editIsStale, startEdit, cancelEdit, finishEdit } = useEditLastMessage(
    chatHistory,
    handleDeleteMessage,
  );

  const handleComposerAsk = useCallback(
    (question: string, identity?: ChatActionIdentity) => handleAsk(question, finishEdit, editingId, editingTail, identity),
    [editingId, editingTail, finishEdit, handleAsk],
  );

  const showReasoning = aiConfig.showReasoning ?? true;

  const renderMessage = useCallback(
    (message: ChatMessage, index: number, setComposerText: (text: string) => void) => (
      <ChatMessageComponent
        message={message}
        messageIndex={index}
        chatHistoryLength={chatHistory.length}
        showReasoning={showReasoning}
        isProcessing={isProcessing}
        onRegenerate={handleRegenerate}
        onDelete={handleDeleteMessage}
        onEdit={index === lastUserIndex ? () => startEdit(message, setComposerText) : undefined}
        onCancelEdit={!editIsStale && message.id === editingId ? () => cancelEdit(setComposerText) : undefined}
      />
    ),
    [
      cancelEdit,
      chatHistory.length,
      editingId,
      editIsStale,
      handleDeleteMessage,
      handleRegenerate,
      isProcessing,
      lastUserIndex,
      showReasoning,
      startEdit,
    ],
  );

  const contextLabels = useMemo(() => {
    const labels = contextEntryIds
      .map((id) => CHARACTER_SECTIONS.find((s) => s.id === id)?.label ?? id)
      .filter(Boolean);
    if (customContextIncluded) labels.push('Custom context');
    return labels;
  }, [contextEntryIds, customContextIncluded]);

  return (
    <AIChatView
      title={t('Ask AI')}
      emptyTitle="Hi, I'm Orion"
      emptyBody={
        <>
          {t('Ask about your character card, brainstorm ideas, or get writing help.')}
          {contextLabels.length === 0 && (
            <>
              {' '}
              {t('Pin sections in')}{' '}<span className="text-fg-muted">{t('AI Context')}</span>{' '}{t('first for better answers.')}
            </>
          )}
        </>
      }
      placeholder={t('Message AI…')}
      contextLabels={contextLabels}
      contextEmptyHint="No context pinned. Use the AI Context panel so Orion can see card sections or custom notes."
      headerLeading={headerLeading}
      headerActions={
        <>
          {headerActions}
          {(run?.interrupted || run?.status === 'failed') && !isProcessing && (
            <button type="button" onClick={() => void (run.interrupted ? handleRetry() : handleRegenerate())} className="rounded border border-border px-2 py-1 text-xs">
              {t('Retry from last user message')}
            </button>
          )}
        </>
      }
      showReasoning={showReasoning}
      chatHistory={chatHistory}
      isProcessing={isProcessing}
      processingIndicator={run?.status === 'queued' || run?.status === 'stopping'
        ? <p className="py-1 text-xs text-fg-muted">{t(run.status === 'queued' ? 'Queued' : 'Stopping')}</p>
        : undefined}
      error={error ?? (run?.interrupted ? 'The request was interrupted.' : run?.status === 'failed' ? run.detail ?? null : null)}
      isStreaming={isStreaming}
      streamingContent={streamingContent}
      streamingReasoning={streamingReasoning}
      actionIdentity={actionIdentity}
      handleAsk={handleComposerAsk}
      staleEdit={editIsStale ? { cancel: cancelEdit, keepAsNew: finishEdit } : undefined}
      handleRegenerate={handleRegenerate}
      handleNewChat={handleNewChat}
      prepareNewChat={prepareNewChat}
      handleDeleteMessage={handleDeleteMessage}
      handleAbort={handleAbort}
      clearError={clearError}
      isHydrating={isHydrating}
      hasOlderMessages={hasOlderMessages}
      onLoadOlder={handleLoadOlder}
      renderMessage={renderMessage}
      onClose={onClose}
    />
  );
}

export default AIChatPanel;
