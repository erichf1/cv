import type { ChatActionIdentity } from '../../db/chatRunTypes';
import React, { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { AIChatView } from '../../components/ai/AIChatView';
import { useEditLastMessage } from '../../components/ai/hooks/useEditLastMessage';
import type { ChatMessage } from '../../components/ai/types';
import type {
  AgentSkill,
  AIConfig,
  CharacterBook,
  LorebookEntryIdentityRemap,
  PromptSettings,
  SamplerSettings,
} from '../../db/characterTypes';
import { stripFences } from '../core/stripFences';
import { computeAgentContextUsage, usageStatus } from '../hosts/lorebook/contextUsage';
import { AgentReviewModal } from '../review/AgentReviewModal';
import { reviewAgainstLatest } from '../session/reviewConflicts';
import type { ReviewDecisions } from '../review/types';
import { AgentChatMessage } from './AgentChatMessage';
import { AgentReviewStatus } from './AgentReviewStatus';
import { formatAgentBusyLabel } from './busyLabel';
import { LiveSpeech } from './LiveSpeech';
import { LiveThinking } from './LiveThinking';
import { agentSamplerSettings } from './agentSampler';
import { contextMeterHistory, keptEditsOptions } from './loopHistory';
import {
  interruptedRunMessageIds,
  LOREBOOK_LOOKUP_TOOLS,
  messageNotices,
  shouldRenderAgentMessage,
  shownToolEvents,
  silentTurnBlocks,
  visibleToolEvents,
  writeRecapLine,
} from './notices';
import { lorebookMentions, skillMentions } from './mentions';
import { lorebookSuggestions } from './suggestions';
import type { AgentToolTarget } from './types';
import { useLorebookAgent } from './useLorebookAgent';
import { useLocale } from '../../i18n';

export interface LorebookAgentChatProps {
  aiConfig: AIConfig;
  samplerSettings: SamplerSettings;
  promptSettings: PromptSettings;
  getBook: () => CharacterBook;
  entryIdentityRemaps?: readonly LorebookEntryIdentityRemap[];
  customContextIncluded: boolean;
  customContextCharLength?: number;
  headerLeading?: ReactNode;
  headerActions?: ReactNode;
  onClose?: () => void;
  onOpenTarget?: (target: AgentToolTarget) => void;
  requireReview?: boolean;
  keepEdits?: boolean;
  skills?: readonly AgentSkill[];
  chatOwnerId: string;
  title?: string;
  emptyBody?: string;
  contextEmptyHint?: string;
  composerHint?: string;
}

export function LorebookAgentChat({
  aiConfig,
  samplerSettings,
  promptSettings,
  getBook,
  entryIdentityRemaps,
  customContextIncluded,
  customContextCharLength = 0,
  headerLeading,
  headerActions,
  onClose,
  title = 'Lorebook agent',
  emptyBody = 'Ask it to build or extend this book from custom context. It can add entries directly. Use Snapshots if you need to roll back.',
  contextEmptyHint = 'Custom context is optional. Enable it in the lorebook sidebar to give the agent source notes.',
  composerHint = 'Stop, then Send to retry · Writes go into this book',
  onOpenTarget,
  requireReview = false,
  keepEdits = false,
  skills,
  chatOwnerId,
}: LorebookAgentChatProps): React.ReactElement {
  const { t } = useLocale();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [isApplyingReview, setIsApplyingReview] = useState(false);
  const session = useLorebookAgent({
    aiConfig,
    samplerSettings,
    promptSettings,
    chatOwnerId,
    requireReview,
    keepEditsInContext: keepEdits,
    skills,
  });
  const reviewRun = session.run?.status === 'needs_review' ? session.run : undefined;
  const pending = reviewRun?.review;
  const review = pending?.kind === 'lorebook' ? pending.payload : null;
  const reviewId = review && reviewRun ? `${reviewRun.id}:${reviewRun.sequence}` : undefined;
  useEffect(() => {
    if (!reviewId) return;
    setReviewOpen(true);
  }, [reviewId]);

  const resolveReview = session.resolveReview;
  const latestBook = review ? getBook() : undefined;
  const handleApplyReview = useCallback(async (decisions: ReviewDecisions | null) => {
    if (!reviewRun) return;
    setIsApplyingReview(true);
    try {
      if (await resolveReview(reviewRun, decisions, latestBook ? { book: latestBook } : undefined)) setReviewOpen(false);
    } finally {
      setIsApplyingReview(false);
    }
  }, [latestBook, resolveReview, reviewRun]);

  const handleDiscardReview = useCallback(() => { void handleApplyReview(null); }, [handleApplyReview]);

  const handleContinue = useCallback((messageId: string) => {
    if (review) setReviewOpen(true);
    else void session.handleContinue(messageId);
  }, [review, session]);

  const handleRegenerateGuarded = useCallback(() => {
    if (review) {
      setReviewOpen(true);
      return Promise.resolve();
    }
    return session.handleRegenerate();
  }, [review, session]);

  // The review outcome is noted on the last agent reply, so deleting replies would move it to an earlier run.
  const handleDeleteGuarded = useCallback(
    (messageId: string) => {
      if (review) {
        setReviewOpen(true);
        return;
      }
      session.handleDeleteMessage(messageId);
    },
    [review, session],
  );

  const { lastUserIndex, editingId, editingTail, editIsStale, startEdit, cancelEdit, finishEdit } = useEditLastMessage(
    session.chatHistory,
    session.handleDeleteMessage,
  );

  const handleEditGuarded = useCallback(
    (message: ChatMessage, setComposerText: (text: string) => void) => {
      if (review) {
        setReviewOpen(true);
        return;
      }
      startEdit(message, setComposerText);
    },
    [review, startEdit],
  );

  const handleComposerAsk = useCallback(
    (question: string, identity?: ChatActionIdentity) => {
      if (review) {
        setReviewOpen(true);
        return Promise.resolve();
      }
      return session.handleAsk(question, editingId, finishEdit, editingTail, identity);
    },
    [editingId, editingTail, finishEdit, review, session],
  );

  const contextLabels = useMemo(() => {
    const labels = ['Entry catalog'];
    if (customContextIncluded) labels.unshift('Custom context');
    return labels;
  }, [customContextIncluded]);

  const agentSampler = useMemo(() => agentSamplerSettings(samplerSettings), [samplerSettings]);

  // While a live prompt count is pinned, the idle estimate is never shown — skip
  // the catalog rebuild + full-history encode that would otherwise run per commit.
  const contextUsage = useMemo(() => {
    if (session.livePromptTokens != null) {
      const limit = Math.max(1, agentSampler.contextLength || 0);
      const percentage = Math.min(100, (session.livePromptTokens / limit) * 100);
      return {
        tokens: session.livePromptTokens,
        limit,
        percentage,
        status: usageStatus(percentage),
      };
    }
    return computeAgentContextUsage({
      book: getBook(),
      customContextCharLength,
      customContextIncluded,
      history: contextMeterHistory(
        session.chatHistory,
        session.toolEventsByMessageId,
        LOREBOOK_LOOKUP_TOOLS,
        session.errorByMessageId,
        keptEditsOptions(keepEdits, agentSampler, aiConfig.modelId),
      ),
      contextLength: agentSampler.contextLength,
      skills,
      cardTargetLanguage: aiConfig.cardTargetLanguage,
    });
  }, [
    aiConfig.modelId,
    aiConfig.cardTargetLanguage,
    customContextCharLength,
    customContextIncluded,
    getBook,
    keepEdits,
    agentSampler,
    skills,
    session.chatHistory,
    session.errorByMessageId,
    session.livePromptTokens,
    session.toolEventsByMessageId,
  ]);

  const lostMessageIds = useMemo(
    () => interruptedRunMessageIds(session.chatHistory, session.toolEventsByMessageId),
    [session.chatHistory, session.toolEventsByMessageId],
  );

  const showReasoning = aiConfig.showReasoning ?? true;
  const turnBlocks = useMemo(
    () =>
      silentTurnBlocks(
        session.chatHistory,
        session.toolEventsByMessageId,
        session.errorByMessageId,
        showReasoning,
      ),
    [session.chatHistory, session.errorByMessageId, session.toolEventsByMessageId, showReasoning],
  );

  const renderMessage = useCallback(
    (message: ChatMessage, index: number, setComposerText: (text: string) => void) => {
      const block = turnBlocks.get(message.id);
      if (block === null) return null;
      const lastIndex = block?.lastIndex ?? index;
      const last = session.chatHistory[lastIndex] ?? message;
      const events = (block?.ids ?? [message.id]).flatMap((id) => session.toolEventsByMessageId[id] ?? []);
      const notices = messageNotices(session.errorByMessageId[last.id], events);
      const toolEvents = shownToolEvents(events);
      const writes = visibleToolEvents(events);
      const writesLost = lostMessageIds.has(message.id);
      const speech = message.role === 'assistant' ? stripFences(message.content) : message.content;
      const recapLine = speech ? null : writeRecapLine(writes, writesLost);
      if (
        !shouldRenderAgentMessage(
          message.role,
          speech,
          toolEvents,
          notices,
          showReasoning ? message.reasoning ?? '' : '',
        )
      ) {
        return null;
      }
      return (
        <AgentChatMessage
          message={block ? { ...message, timestamp: last.timestamp, stats: last.stats } : message}
          messageIndex={lastIndex}
          chatHistoryLength={session.chatHistory.length}
          isProcessing={session.isProcessing}
          showReasoning={showReasoning}
          showRegenerate
          notices={notices}
          toolEvents={toolEvents}
          writesLost={writesLost}
          recapLine={recapLine}
          onRegenerate={handleRegenerateGuarded}
          onDelete={handleDeleteGuarded}
          onOpenTarget={onOpenTarget}
          onContinue={
            lastIndex === session.chatHistory.length - 1 && !session.isProcessing
              ? () => handleContinue(last.id)
              : undefined
          }
          onEdit={
            index === lastUserIndex
              ? () => handleEditGuarded(message, setComposerText)
              : undefined
          }
          onCancelEdit={
            !editIsStale && message.id === editingId ? () => cancelEdit(setComposerText) : undefined
          }
        />
      );
    },
    [
      cancelEdit,
      editingId,
      editIsStale,
      handleContinue,
      handleDeleteGuarded,
      handleEditGuarded,
      handleRegenerateGuarded,
      lastUserIndex,
      lostMessageIds,
      onOpenTarget,
      session.errorByMessageId,
      session.isProcessing,
      session.toolEventsByMessageId,
      session.chatHistory,
      showReasoning,
      turnBlocks,
    ],
  );

  const reviewChanges = useMemo(
    () => review && latestBook ? reviewAgainstLatest({ kind: 'lorebook', payload: review }, latestBook, undefined, entryIdentityRemaps) : [],
    [review, latestBook, entryIdentityRemaps],
  );
  const hasPendingReview = review != null;

  return (
    <>
    <AIChatView
      title={title}
      emptyTitle={title}
      emptyBody={emptyBody}
      placeholder={t('Tell the agent what to add…')}
      contextLabels={contextLabels}
      contextEmptyHint={contextEmptyHint}
      composerHint={composerHint}
      composerDisabled={hasPendingReview}
      composerDisabledPlaceholder="Pending agent writes. Accept or reject via the yellow Review button…"
      composerDisabledHint="Review pending. Accept or reject via the yellow Review button above"
      headerLeading={headerLeading}
      headerActions={
        <>
          <AgentReviewStatus
            requireReview={requireReview}
            pendingCount={review && !reviewOpen ? reviewChanges.length : null}
            onOpen={() => setReviewOpen(true)}
          />
          {headerActions}
          {(session.run?.interrupted || session.run?.status === 'failed') && !review && !session.isProcessing && (
            <button type="button" onClick={() => void (session.run?.interrupted ? session.handleRetry() : session.handleRegenerate())} className="rounded border border-border px-2 py-1 text-xs">
              {t('Retry from last user message')}
            </button>
          )}
        </>
      }
      showReasoning={false}
      showRegenerate
      showStreamDraft={false}
      contextUsage={contextUsage}
      chatHistory={session.chatHistory}
      isProcessing={session.isProcessing}
      error={session.error && !Object.values(session.errorByMessageId).includes(session.error)
        ? session.error
        : session.run?.status === 'failed' && !session.error ? session.run.detail ?? null : null}
      isStreaming={session.isStreaming}
      streamingContent={session.streamingContent}
      streamingReasoning={session.streamingReasoning}
      actionIdentity={session.actionIdentity}
      handleAsk={handleComposerAsk}
      staleEdit={editIsStale ? { cancel: cancelEdit, keepAsNew: finishEdit } : undefined}
      handleRegenerate={handleRegenerateGuarded}
      handleNewChat={session.handleNewChat}
      prepareNewChat={session.prepareNewChat}
      handleDeleteMessage={handleDeleteGuarded}
      handleAbort={session.handleAbort}
      clearError={session.clearError}
      isHydrating={session.isHydrating}
      hasOlderMessages={session.hasOlderMessages}
      onLoadOlder={session.handleLoadOlder}
      onClose={onClose}
      emptySuggestions={lorebookSuggestions(getBook(), customContextIncluded)}
      mentionOptions={() => [...lorebookMentions(getBook()), ...skillMentions(skills)]}
      renderMessage={renderMessage}
      processingIndicator={
        <div className="py-1 text-fg-muted">
          <div className="flex items-center gap-2">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            <span className="text-xs">
              {session.busyAction
                ? formatAgentBusyLabel(session.busyAction, getBook().entries)
                : t(session.run?.status === 'queued' ? 'Queued' : session.run?.status === 'stopping' ? 'Stopping' : 'Working…')}
            </span>
          </div>
          {aiConfig.showReasoning !== false ? (
            <LiveThinking text={session.streamingReasoning} />
          ) : null}
          <LiveSpeech text={session.streamingContent} isStreaming={session.isStreaming} />
        </div>
      }
    />
    {review && reviewOpen && (
      <AgentReviewModal
        key={reviewId}
        changes={reviewChanges}
        currentBook={latestBook}
        proposedBook={review.proposedBook}
        error={session.error}
        isApplying={isApplyingReview || session.isHydrating || session.isProcessing}
        onApply={(decisions) => void handleApplyReview(decisions)}
        onDiscard={handleDiscardReview}
        onMinimize={() => setReviewOpen(false)}
      />
    )}
    </>
  );
}
