import type { ChatActionIdentity } from '../../db/chatRunTypes';
import React, { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useLiveQuery } from 'dexie-react-hooks';
import { characterDb } from '../../db';
import { AIChatView } from '../../components/ai/AIChatView';
import { useEditLastMessage } from '../../components/ai/hooks/useEditLastMessage';
import type { ChatMessage } from '../../components/ai/types';
import type {
  AgentSkill,
  AIConfig,
  CharacterBook,
  CharacterSpec,
  LorebookEntryIdentityRemap,
  PromptSettings,
  SamplerSettings,
} from '../../db/characterTypes';
import { stripFences } from '../core/stripFences';
import { computeCharacterAgentContextUsage, usageStatus } from '../hosts/character/contextUsage';
import { AgentReviewModal } from '../review/AgentReviewModal';
import { reviewAgainstLatest } from '../session/reviewConflicts';
import { needsCardOnlyReview } from '../session/ownerAdapters';
import type { ReviewDecisions } from '../review/types';
import { AgentChatMessage } from './AgentChatMessage';
import { AgentReviewStatus } from './AgentReviewStatus';
import { formatAgentBusyLabel } from './busyLabel';
import { LiveSpeech } from './LiveSpeech';
import { LiveThinking } from './LiveThinking';
import {
  CHARACTER_LOOKUP_TOOLS,
  interruptedRunMessageIds,
  messageNotices,
  shouldRenderAgentMessage,
  shownToolEvents,
  silentTurnBlocks,
  visibleToolEvents,
  writeRecapLine,
} from './notices';
import { agentSamplerSettings } from './agentSampler';
import { contextMeterHistory, keptEditsOptions } from './loopHistory';
import { characterMentions, skillMentions } from './mentions';
import { characterSuggestions } from './suggestions';
import type { AgentToolTarget } from './types';
import { useCharacterAgent } from './useCharacterAgent';
import { useLocale } from '../../i18n';

export interface CharacterAgentChatProps {
  aiConfig: AIConfig;
  samplerSettings: SamplerSettings;
  promptSettings: PromptSettings;
  getSpec: () => CharacterSpec;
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
}

export function CharacterAgentChat({
  aiConfig,
  samplerSettings,
  promptSettings,
  getSpec,
  getBook,
  entryIdentityRemaps,
  customContextIncluded,
  customContextCharLength = 0,
  headerLeading,
  headerActions,
  onClose,
  onOpenTarget,
  requireReview = false,
  keepEdits = false,
  skills,
  chatOwnerId,
}: CharacterAgentChatProps): React.ReactElement {
  const { t } = useLocale();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [isApplyingReview, setIsApplyingReview] = useState(false);
  const session = useCharacterAgent({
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
  const review = pending?.kind === 'character' ? pending.payload : null;
  const reviewsBook = !!review?.proposedBook;
  const reviewAttachment = useLiveQuery(async () => reviewsBook ? {
    characterId: chatOwnerId,
    row: await characterDb.getCharacterLorebookAttachments(chatOwnerId),
  } : undefined, [chatOwnerId, reviewsBook]);
  const cardOnly = !!reviewRun && reviewsBook && reviewAttachment?.characterId === chatOwnerId
    && needsCardOnlyReview(reviewRun, reviewAttachment.row);
  const reviewId = review && reviewRun ? `${reviewRun.id}:${reviewRun.sequence}` : undefined;
  useEffect(() => {
    if (!reviewId) return;
    setReviewOpen(true);
  }, [reviewId]);

  const resolveReview = session.resolveReview;
  const latestSpec = review ? getSpec() : undefined;
  const latestBook = review ? getBook() : undefined;
  const handleApplyReview = useCallback(async (decisions: ReviewDecisions | null) => {
    if (!reviewRun) return;
    setIsApplyingReview(true);
    try {
      if (await resolveReview(reviewRun, decisions, latestBook ? { book: latestBook, spec: latestSpec } : undefined, cardOnly ? 'card-only' : undefined)) setReviewOpen(false);
    } finally {
      setIsApplyingReview(false);
    }
  }, [cardOnly, latestBook, latestSpec, resolveReview, reviewRun]);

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
    const labels = ['Field catalog', 'Entry catalog'];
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
    return computeCharacterAgentContextUsage({
      spec: getSpec(),
      book: getBook(),
      customContextCharLength,
      customContextIncluded,
      history: contextMeterHistory(
        session.chatHistory,
        session.toolEventsByMessageId,
        CHARACTER_LOOKUP_TOOLS,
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
    getSpec,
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
      const toolEvents = shownToolEvents(events, CHARACTER_LOOKUP_TOOLS);
      const writes = visibleToolEvents(events, CHARACTER_LOOKUP_TOOLS);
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
    () => review && latestBook ? reviewAgainstLatest({ kind: 'character', payload: review }, latestBook, latestSpec, entryIdentityRemaps) : [],
    [review, latestBook, latestSpec, entryIdentityRemaps],
  );
  const hasPendingReview = review != null;

  return (
    <>
    <AIChatView
      title={t('Character agent')}
      emptyTitle={t('Character agent')}
      emptyBody="Ask it to fill or revise this card from custom context. It writes spec fields, greetings, and the embedded lorebook. Use Snapshots if you need to roll back."
      placeholder={t('Tell the agent what to write…')}
      contextLabels={contextLabels}
      contextEmptyHint="Custom context is optional. Enable it in the AI Context panel to give the agent source notes."
      composerHint="Stop, then Send to retry · Writes go into this card"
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
      emptySuggestions={characterSuggestions(getSpec(), getBook(), customContextIncluded)}
      mentionOptions={() => [...characterMentions(getSpec(), getBook()), ...skillMentions(skills)]}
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
        cardOnly={cardOnly}
        isApplying={isApplyingReview || session.isHydrating || session.isProcessing}
        onApply={(decisions) => void handleApplyReview(decisions)}
        onDiscard={handleDiscardReview}
        onMinimize={() => setReviewOpen(false)}
      />
    )}
    </>
  );
}
