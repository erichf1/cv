import type { ChatMessage } from '../../components/ai/types';
import {
  abortResponseStats, accumulateResponseStats, clipCommitReasoning, COMMIT_REASONING_MAX_CHARS,
  generateMessageId, lastUserMessageIndex, LIVE_CONTENT_MAX_CHARS, toResponseStats,
} from '../../components/ai/utils';
import type { AgentSkill, AIConfig, PromptSettings, SamplerSettings, StoredChatMessage } from '../../db/characterTypes';
import { chatRunIsActive, reviewEntriesExpiredEvent, sameChatActionIdentity, type ChatActionIdentity, type ChatReview, type ChatReviewIdentity, type ChatRun, type ChatRunThread } from '../../db/chatRunTypes';
import { AIError, AIService, type ChatMessage as ServiceChatMessage } from '../../services/AIService';
import { CHAT_UI_HARD_WINDOW, CHAT_UI_MAX_WINDOW, chatHistoryService, chatThreadKey } from '../../services/ChatHistoryService';
import { CHAT_RUN_HEARTBEAT_MS, CHAT_RUN_PARTIAL_LIMIT, ChatConversationChanged, ChatRunLeaseLost, chatRunRepository, type ChatConversationExpectation, type ChatRunCheckpoint } from '../../services/ChatRunRepository';
import { chatMessageToStored, renumberEntryEvents, storedToAgentThread } from '../../services/chatHistoryMap';
import { readSavedOrionContext, runOrionTurn, type OrionContextSelection } from '../../services/OrionSessionRunner';
import { lorebookAttachmentService, runLinkedLorebookTransaction } from '../../services/LorebookAttachmentService';
import { createProviderSessionId, getProviderSelectionId, isOpenCodeGoBaseUrl } from '../../services/providers';
import { flushChatOwner, registerChatOwnerCancellation } from '../../utils/chatSessionFlush';
import { ChunkString } from '../../utils/chunkString';
import { AGENT_MAX_OUTPUT_TOKENS, runLoop } from '../core/runLoop';
import { withTransientRetry } from '../core/retry';
import { stripFences } from '../core/stripFences';
import type { AgentHost, AgentMessage } from '../core/types';
import { estimateToolTokens } from '../hosts/toolTokens';
import type { ReviewDecisions } from '../review/types';
import { agentSamplerSettings } from '../ui/agentSampler';
import { noteRunFinished } from '../ui/finishNotice';
import { LIVE_REASONING_FLUSH_MS, LIVE_REASONING_MAX_CHARS } from '../ui/liveReasoning';
import { keptEditsOptions, toLoopHistory } from '../ui/loopHistory';
import {
  CHARACTER_LOOKUP_TOOLS, interruptedRunNotice, LOREBOOK_LOOKUP_TOOLS, REVIEW_NOTE_TOOL, RUN_INTERRUPTED_TOOL,
  toAgentToolEvent, TURN_LIMIT_NOTICE, visibleToolEvents,
} from '../ui/notices';
import { estimatePromptTokens } from '../ui/promptUsage';
import { clearRunMarker, readRunMarker } from '../ui/runMarker';
import { liveAgentSpeech } from '../ui/speechDraft';
import type { AgentBusyAction, AgentToolEvent } from '../ui/types';
import { prepareOwnerHost, saveOwnerReview, type ReviewBase } from './ownerAdapters';
import { reviewChanges } from './reviewConflicts';

const MAX_CONCURRENT_RUNS = 4;
const PARTIAL_CHECKPOINT_MS = 1_000;

export interface SessionInputs {
  aiConfig: AIConfig;
  samplerSettings: SamplerSettings;
  promptSettings: PromptSettings;
  keepEditsInContext?: boolean;
  requireReview?: boolean;
  skills?: readonly AgentSkill[];
  orionContext?: OrionContextSelection;
  readOrionContext?: () => Promise<string[]>;
  createHost?: () => AgentHost;
  flushDraft?: () => void | Promise<void>;
  lookupToolNames?: ReadonlySet<string>;
  onRunningChange?: (running: boolean) => void;
}

interface SessionSnapshot {
  actionIdentity?: ChatActionIdentity;
  chatHistory: ChatMessage[];
  toolEventsByMessageId: Record<string, AgentToolEvent[]>;
  errorByMessageId: Record<string, string>;
  isHydrating: boolean;
  hasOlderMessages: boolean;
  isProcessing: boolean;
  isStreaming: boolean;
  streamingContent: string;
  streamingReasoning: string;
  livePromptTokens: number | null;
  busyAction: AgentBusyAction | null;
  error: string | null;
  run: ChatRun | undefined;
}

interface RunExecution {
  controller: AbortController;
  service?: AIService;
  row?: ChatRun;
  discarded: boolean;
  writes: Promise<void>;
  dirty: Map<string, StoredChatMessage>;
  lastCheckpointAt: number;
  task?: Promise<boolean>;
}

interface SendOptions {
  regenerate?: boolean;
  retry?: boolean;
  replaceId?: string | null;
  expectedTail?: string;
  beforeSend?: () => void;
  expectedAction?: ChatActionIdentity;
  expectedRunId?: string;
}

const emptySnapshot: SessionSnapshot = {
  chatHistory: [], toolEventsByMessageId: {}, errorByMessageId: {},
  isHydrating: false, hasOlderMessages: false, isProcessing: false, isStreaming: false,
  streamingContent: '', streamingReasoning: '', livePromptTokens: null,
  busyAction: null, error: null, run: undefined,
};

export function clipAgentHistoryWindow(
  history: ChatMessage[],
  toolEventsByMessageId: Record<string, AgentToolEvent[]>,
  errorByMessageId: Record<string, string>,
  max = CHAT_UI_MAX_WINDOW,
) {
  const clipped = history.length > max;
  if (!clipped) return { history, toolEventsByMessageId, errorByMessageId, clipped };
  const kept = history.slice(-max);
  const ids = new Set(kept.map((message) => message.id));
  return {
    history: kept,
    toolEventsByMessageId: Object.fromEntries(Object.entries(toolEventsByMessageId).filter(([id]) => ids.has(id))),
    errorByMessageId: Object.fromEntries(Object.entries(errorByMessageId).filter(([id]) => ids.has(id))),
    clipped,
  };
}

function toServiceMessages(messages: AgentMessage[]): ServiceChatMessage[] {
  return messages.map((message) => ({
    role: message.role,
    content: message.content,
    tool_call_id: message.tool_call_id,
    reasoning_content: message.reasoning_content,
    ...(message.anthropicContent && { anthropicContent: message.anthropicContent }),
    tool_calls: message.tool_calls?.map((call) => ({
      id: call.id, type: 'function',
      function: { name: call.name, arguments: call.arguments },
      ...(call.extraContent && { extra_content: call.extraContent }),
    })),
  }));
}

export class AgentThread {
  private readonly listeners = new Set<() => void>();
  private snapshot: SessionSnapshot;
  private sequence = new Map<string, number>();
  private maxSeq = 0;
  private loading?: Promise<void>;
  private refreshRevision = 0;
  private transcriptRevision?: string;
  private conversationId?: string;
  private transcriptRefreshPending = false;
  private stopTranscriptWatch?: () => void;
  private paging?: Promise<void>;
  private deleting?: Promise<void>;
  private execution?: RunExecution;
  private editFence = 0;
  private ready: boolean;
  private clearing = false;
  private temporaryProviderId?: string;
  private readonly content = new ChunkString();
  private readonly reasoning = new ChunkString();
  private streamTimer?: ReturnType<typeof setTimeout>;
  private partialTimer?: ReturnType<typeof setTimeout>;

  readonly thread: ChatRunThread;
  private readonly app: AgentSessionService;
  private readonly durable: boolean;

  constructor(thread: ChatRunThread, app: AgentSessionService, durable: boolean) {
    this.thread = thread;
    this.app = app;
    this.durable = durable;
    this.ready = !thread.ownerId;
    this.snapshot = thread.ownerId ? { ...emptySnapshot, isHydrating: true } : emptySnapshot;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.durable) {
      this.stopTranscriptWatch ??= chatHistoryService.watchTranscript(this.thread, (revision) => {
        if (revision === this.transcriptRevision) return;
        this.transcriptRefreshPending = true;
        this.refreshObservedTranscript();
      }, (error) => console.error('Could not observe chat history:', error));
    }
    void this.hydrate();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        this.stopTranscriptWatch?.();
        this.stopTranscriptWatch = undefined;
      }
      this.app.releaseUnused();
    };
  };

  getSnapshot = () => this.snapshot;

  get isDurable(): boolean { return this.durable; }

  get canRelease(): boolean {
    return !this.listeners.size && !this.execution && !this.clearing && !this.loading && !this.paging && !this.deleting;
  }

  private update(patch: Partial<SessionSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach((listener) => listener());
  }

  private refreshObservedTranscript() {
    if (!this.transcriptRefreshPending || !this.listeners.size || this.execution || this.clearing || this.deleting || this.loading) return;
    this.transcriptRefreshPending = false;
    void this.hydrate(true);
  }

  private hydrate(force = false): Promise<void> {
    if (!this.thread.ownerId || (this.ready && !force)) return Promise.resolve();
    this.refreshRevision += 1;
    if (this.loading) return this.loading;
    const generation = this.editFence;
    this.update({ isHydrating: true });
    this.loading = (async () => {
      try {
        let revision: number;
        do {
          revision = this.refreshRevision;
          const transcriptRevision = this.durable ? await chatHistoryService.getTranscriptRevision(this.thread) : undefined;
          const page = await chatHistoryService.loadTail(this.thread);
          const actionIdentity = this.durable ? await chatRunRepository.readActionIdentity(this.thread) : undefined;
          const currentTranscript = this.durable ? await chatHistoryService.getTranscriptRevision(this.thread) : undefined;
          if (generation !== this.editFence) return;
          if (transcriptRevision !== currentTranscript) this.refreshRevision += 1;
          if (revision !== this.refreshRevision) continue;
          this.transcriptRevision = transcriptRevision;
          this.conversationId = actionIdentity?.conversationId;
          const mapped = storedToAgentThread(page.messages);
          this.sequence = mapped.seqById;
          this.maxSeq = page.messages.at(-1)?.seq ?? 0;
          this.ready = true;
          this.update({
            toolEventsByMessageId: mapped.toolEventsByMessageId,
            errorByMessageId: mapped.errorByMessageId,
            chatHistory: mapped.history,
            actionIdentity,
            hasOlderMessages: page.hasMore,
            isHydrating: false,
          });
          if (this.thread.panel === 'agent') await this.consumeLegacyMarker();
        } while (revision !== this.refreshRevision);
      } catch {
        if (generation === this.editFence) this.update({ isHydrating: false, error: 'Could not load chat history.' });
      } finally {
        this.loading = undefined;
        this.refreshObservedTranscript();
        this.app.releaseUnused();
      }
    })();
    return this.loading;
  }

  private async consumeLegacyMarker() {
    if (typeof localStorage === 'undefined') return;
    const marker = readRunMarker(this.thread);
    if (!marker) return;
    const history = this.snapshot.chatHistory;
    const user = lastUserMessageIndex(history);
    if (user >= 0) {
      const run = history.slice(user + 1);
      const lookup = this.thread.ownerType === 'character' ? CHARACTER_LOOKUP_TOOLS : LOREBOOK_LOOKUP_TOOLS;
      const wrote = run.some((message) => visibleToolEvents(this.snapshot.toolEventsByMessageId[message.id] ?? [], lookup).some((event) => event.ok));
      const reply = run.at(-1) ?? this.commitAssistant('', undefined, true);
      this.addEvent(reply, { toolName: RUN_INTERRUPTED_TOOL, ok: false, message: interruptedRunNotice(wrote, marker.reviewWaiting) });
      if (this.durable) await chatRunRepository.saveLegacyNotice(this.stored(reply), history[user].id);
      else await chatHistoryService.put(this.stored(reply));
    }
    clearRunMarker(this.thread);
  }

  receive(row: ChatRun | undefined) {
    if (!this.durable) return;
    if (this.execution) {
      const local = this.execution.row;
      if (local && (!row || local.id !== row.id || local.fence !== row.fence)) {
        // A live-query emission can predate a local commit. Validate before dropping a run.
        void chatRunRepository.guard(local).catch(() => {
          if (this.execution?.row?.fence === local.fence) this.abortExecution(true);
        });
      } else if (local && row?.cancelRequested && row.leaseUntil && row.sequence >= local.sequence) {
        this.abortExecution(false);
        this.update({ run: row });
      }
      return;
    }
    if (this.clearing) return;
    const previous = this.snapshot.run;
    const changed = previous?.id !== row?.id || previous?.status !== row?.status || previous?.sequence !== row?.sequence
      || !!previous?.leaseUntil !== !!row?.leaseUntil;
    if (!changed && previous?.dismissed === row?.dismissed) return;
    this.update({ run: row, isProcessing: !!row && (chatRunIsActive(row) || !!row.leaseUntil) });
    if (changed && this.listeners.size) {
      void this.hydrate(true);
    }
  }

  handleLoadOlder = async () => {
    await this.loadBefore();
  };

  private loadBefore(deletedSeq?: number): Promise<void> {
    if (this.paging) return this.paging;
    const anchor = this.snapshot.chatHistory[0]?.id;
    const before = anchor ? this.sequence.get(anchor) : deletedSeq;
    if (before == null || !this.ready || this.snapshot.isHydrating || this.snapshot.chatHistory.length >= CHAT_UI_HARD_WINDOW) {
      return Promise.resolve();
    }
    const generation = this.editFence;
    const refresh = this.refreshRevision;
    const displayedRevision = this.transcriptRevision;
    this.paging = (async () => {
      try {
        const revision = this.durable ? await chatHistoryService.getTranscriptRevision(this.thread) : undefined;
        const page = await chatHistoryService.loadBefore(this.thread, before);
        const current = this.durable ? await chatHistoryService.getTranscriptRevision(this.thread) : undefined;
        if (generation !== this.editFence || refresh !== this.refreshRevision) return;
        if (revision !== displayedRevision || revision !== current || displayedRevision !== this.transcriptRevision
          || anchor !== this.snapshot.chatHistory[0]?.id || (anchor && before !== this.sequence.get(anchor))) {
          this.transcriptRefreshPending = true;
          this.refreshObservedTranscript();
          return;
        }
        const mapped = storedToAgentThread(page.messages);
        const visible = this.snapshot.chatHistory;
        const earlier = mapped.history.filter((message) => !this.sequence.has(message.id));
        const room = CHAT_UI_HARD_WINDOW - visible.length;
        const kept = earlier.slice(Math.max(0, earlier.length - room));
        const ids = new Set(kept.map((message) => message.id));
        for (const [id, seq] of mapped.seqById) if (ids.has(id)) this.sequence.set(id, seq);
        this.update({
          chatHistory: [...kept, ...visible],
          toolEventsByMessageId: { ...mapped.toolEventsByMessageId, ...this.snapshot.toolEventsByMessageId },
          errorByMessageId: { ...mapped.errorByMessageId, ...this.snapshot.errorByMessageId },
          hasOlderMessages: page.hasMore || kept.length < earlier.length,
        });
      } catch {
        this.update({ error: 'Could not load earlier messages.' });
      } finally {
        this.paging = undefined;
        this.app.releaseUnused();
      }
    })();
    return this.paging;
  }

  private stored(message: ChatMessage): StoredChatMessage {
    let seq = this.sequence.get(message.id);
    if (seq === undefined) {
      seq = ++this.maxSeq;
      this.sequence.set(message.id, seq);
    }
    return chatMessageToStored(message, { ...this.thread, seq }, {
      toolEvents: this.snapshot.toolEventsByMessageId[message.id],
      error: this.snapshot.errorByMessageId[message.id],
    });
  }

  private persist(message: ChatMessage) {
    if (!this.thread.ownerId) return;
    const row = this.stored(message);
    if (this.durable && this.execution) this.execution.dirty.set(row.id, row);
    else if (!this.durable) void chatHistoryService.put(row);
  }

  private commit(message: ChatMessage) {
    this.persist(message);
    const trimmed = clipAgentHistoryWindow(
      [...this.snapshot.chatHistory, message], this.snapshot.toolEventsByMessageId, this.snapshot.errorByMessageId,
    );
    if (trimmed.clipped) this.pruneSequence(trimmed.history);
    this.update({
      chatHistory: trimmed.history,
      toolEventsByMessageId: trimmed.toolEventsByMessageId,
      errorByMessageId: trimmed.errorByMessageId,
      hasOlderMessages: this.snapshot.hasOlderMessages || trimmed.clipped,
    });
  }

  private commitAssistant(content: string, reasoning?: string, streaming = false): ChatMessage {
    const message: ChatMessage = {
      id: generateMessageId(), role: 'assistant', content, reasoning: clipCommitReasoning(reasoning),
      timestamp: Date.now(), suppressInitialAnimation: streaming,
    };
    this.commit(message);
    return message;
  }

  private addEvent(message: ChatMessage, event: AgentToolEvent) {
    const events = this.snapshot.toolEventsByMessageId;
    this.update({ toolEventsByMessageId: { ...events, [message.id]: [...(events[message.id] ?? []), event] } });
    this.persist(message);
  }

  private noteError(error: string, target?: ChatMessage) {
    const patch = target ? { errorByMessageId: { ...this.snapshot.errorByMessageId, [target.id]: error } } : {};
    this.update({ error, ...patch });
    if (target) this.persist(target);
  }

  private pruneSequence(history: ChatMessage[]) {
    const ids = new Set(history.map((message) => message.id));
    for (const id of this.sequence.keys()) if (!ids.has(id)) this.sequence.delete(id);
  }

  private replaceHistory(history: ChatMessage[]) {
    const ids = new Set(history.map((message) => message.id));
    this.pruneSequence(history);
    this.update({
      chatHistory: history,
      toolEventsByMessageId: Object.fromEntries(Object.entries(this.snapshot.toolEventsByMessageId).filter(([id]) => ids.has(id))),
      errorByMessageId: Object.fromEntries(Object.entries(this.snapshot.errorByMessageId).filter(([id]) => ids.has(id))),
      error: null,
      livePromptTokens: null,
    });
  }

  handleDeleteMessage = (id: string): void => {
    if (this.snapshot.isProcessing || this.snapshot.run?.review || this.clearing || this.deleting) return;
    const index = this.snapshot.chatHistory.findIndex((row) => row.id === id);
    if (index < 0) return;
    const fromSeq = this.sequence.get(id);
    const next = this.snapshot.chatHistory.slice(0, index);
    const remove = async () => {
      if (fromSeq !== undefined) {
        if (this.durable) {
          if (!(await chatRunRepository.truncate(this.thread, id, fromSeq))) {
            await this.hydrate(true);
            return;
          }
        } else {
          await chatHistoryService.deleteFrom(this.thread, fromSeq);
        }
      }
      this.replaceHistory(next);
      if (!next.length && this.snapshot.hasOlderMessages) {
        if (this.durable) await this.hydrate(true);
        else await this.loadBefore(fromSeq);
      }
    };
    this.deleting = remove().catch(() => this.noteError('Could not write chat history.')).finally(() => {
      this.deleting = undefined;
      this.refreshObservedTranscript();
      this.app.releaseUnused();
    });
  };

  clearError = () => this.update({ error: null });

  private abortExecution(discard: boolean) {
    const execution = this.execution;
    if (!execution) return;
    execution.discarded ||= discard;
    if (execution.controller.signal.aborted) return;
    execution.controller.abort();
    execution.service?.abort();
    this.update({ isStreaming: false, busyAction: null });
  }

  handleAbort = () => {
    if (!this.durable || (this.execution && !this.execution.row)) {
      this.abortExecution(false);
    } else if (this.snapshot.run) {
      void this.stopRun(this.snapshot.run.id).catch(() => this.noteError('Could not stop chat in another tab.'));
    }
  };

  async stopRun(id: string): Promise<void> {
    if (!(await chatRunRepository.requestStop(this.thread, id))) return;
    if (this.execution?.row?.id === id) this.abortExecution(false);
    const run = this.snapshot.run;
    if (run?.id === id && chatRunIsActive(run)) this.update({ run: { ...run, status: 'stopping' } });
  }

  async clear(transcript: boolean, expectedConversation?: ChatConversationExpectation) {
    if (this.clearing) return;
    this.clearing = true;
    const abortLocal = () => {
      this.editFence += 1;
      this.abortExecution(true);
    };
    if (!expectedConversation) abortLocal();
    this.update({ isProcessing: true });
    try {
      const fence = this.durable ? await chatRunRepository.invalidate(this.thread, transcript, expectedConversation) : undefined;
      if (expectedConversation) abortLocal();
      await this.execution?.task;
      await this.deleting;
      if (fence) await chatRunRepository.clear(this.thread, transcript, fence);
      else if (!this.durable && this.thread.ownerId && transcript) await chatHistoryService.clear(this.thread);
      if (typeof localStorage !== 'undefined') clearRunMarker(this.thread);
      if (transcript) {
        const actionIdentity = this.durable ? await chatRunRepository.readActionIdentity(this.thread) : undefined;
        this.conversationId = actionIdentity?.conversationId;
        this.temporaryProviderId = undefined;
        this.sequence.clear();
        this.maxSeq = 0;
        this.ready = true;
        this.update({ ...emptySnapshot, actionIdentity });
      } else {
        this.update({ run: undefined, isProcessing: false });
        await this.loading;
        if (this.listeners.size) await this.hydrate(true);
      }
    } catch (error) {
      if (error instanceof ChatConversationChanged) {
        this.transcriptRefreshPending = true;
        this.update({ isProcessing: !!this.execution });
        this.noteError('The conversation changed. Open New chat again to confirm.');
        return;
      }
      this.noteError('Could not write chat history.');
      this.update({ isProcessing: false });
      if (!transcript) throw new Error('Could not cancel chat for this owner.');
    } finally {
      this.clearing = false;
      this.refreshObservedTranscript();
      this.app.releaseUnused();
    }
  }

  handleNewChat = () => { void this.clear(true); };

  prepareNewChat = () => {
    const target = this.durable ? { id: this.conversationId } : undefined;
    return () => this.clear(true, target);
  };

  private clearPartialTimer() {
    if (this.partialTimer !== undefined) clearTimeout(this.partialTimer);
    this.partialTimer = undefined;
  }

  private clearStream() {
    this.clearPartialTimer();
    if (this.streamTimer !== undefined) clearTimeout(this.streamTimer);
    this.streamTimer = undefined;
    this.content.clear();
    this.reasoning.clear();
    this.update({ streamingContent: '', streamingReasoning: '' });
  }

  private appendChunk(execution: RunExecution, chunk: { content?: string; reasoning?: string }, showReasoning: boolean) {
    if (this.execution !== execution || execution.controller.signal.aborted) return;
    if (chunk.content) this.content.append(chunk.content);
    if (chunk.reasoning) this.reasoning.append(chunk.reasoning);
    if (this.reasoning.length > COMMIT_REASONING_MAX_CHARS * 2) this.reasoning.capToTail(COMMIT_REASONING_MAX_CHARS);
    if (this.streamTimer === undefined) {
      this.streamTimer = setTimeout(() => {
        this.streamTimer = undefined;
        const content = this.thread.panel === 'agent'
          ? liveAgentSpeech(this.content.toString()) : this.content.tail(LIVE_CONTENT_MAX_CHARS);
        this.update({ streamingContent: content, streamingReasoning: showReasoning ? this.reasoning.tail(LIVE_REASONING_MAX_CHARS) : '' });
      }, LIVE_REASONING_FLUSH_MS);
    }
    if (!execution.row || this.partialTimer !== undefined) return;
    const delay = PARTIAL_CHECKPOINT_MS - (Date.now() - execution.lastCheckpointAt);
    const persistPartial = () => {
      this.partialTimer = undefined;
      if (this.execution !== execution || execution.controller.signal.aborted) return;
      execution.lastCheckpointAt = Date.now();
      const content = this.thread.panel === 'agent' ? stripFences(this.content.toString()) : this.content.toString();
      void this.checkpoint(execution, {
        partial: { content: content.slice(-CHAT_RUN_PARTIAL_LIMIT), reasoning: clipCommitReasoning(this.reasoning.toString()) },
      }).catch(() => this.abortExecution(false));
    };
    if (delay <= 0) persistPartial();
    else this.partialTimer = setTimeout(persistPartial, delay);
  }

  private checkpoint(execution: RunExecution, patch: ChatRunCheckpoint, includeMessages = false): Promise<void> {
    if (!execution.row) return Promise.resolve();
    const messages = includeMessages ? [...execution.dirty.values()] : [];
    if (includeMessages) execution.dirty.clear();
    const next = execution.writes.then(async () => {
      if (execution.discarded || !execution.row) throw new ChatRunLeaseLost();
      const row = await chatRunRepository.checkpoint(execution.row, patch, messages);
      execution.row = row;
      if (row.cancelRequested) this.abortExecution(false);
      this.update({ run: row });
    });
    execution.writes = next;
    return next;
  }

  async keepLease() {
    const execution = this.execution;
    if (!execution?.row || !execution.row.leaseUntil || execution.discarded) return;
    const row = execution.row;
    try {
      const renewed = await chatRunRepository.heartbeat(row);
      if (this.execution === execution && renewed.cancelRequested) this.abortExecution(false);
    } catch (error) {
      if (this.execution === execution && execution.row?.leaseUntil && error instanceof ChatRunLeaseLost) this.abortExecution(true);
    }
  }

  submit(inputs: SessionInputs, question: string, options: SendOptions = {}): Promise<boolean> {
    if (this.execution || this.clearing || this.snapshot.isProcessing) {
      this.noteError('This chat is already working.');
      return Promise.resolve(false);
    }
    if (!this.ready || this.snapshot.isHydrating || this.snapshot.run?.review) return Promise.resolve(false);
    if (options.expectedAction && (!this.snapshot.actionIdentity
      || !sameChatActionIdentity(options.expectedAction, this.snapshot.actionIdentity))) {
      this.noteError('The conversation changed while you were editing.');
      return Promise.resolve(false);
    }
    if (!inputs.aiConfig.modelId?.trim()) {
      this.noteError('Please configure AI settings first');
      return Promise.resolve(false);
    }
    const trimmed = question.trim();
    const regenerate = options.regenerate || options.retry || !trimmed;
    if (regenerate && !options.regenerate && !options.retry && this.thread.panel === 'orion') {
      const last = this.snapshot.chatHistory.at(-1);
      if (!last || (last.role === 'assistant' && last.content.trim())) return Promise.resolve(false);
    }

    const frozen: SessionInputs = {
      ...inputs,
      aiConfig: structuredClone(inputs.aiConfig),
      samplerSettings: structuredClone(inputs.samplerSettings),
      promptSettings: structuredClone(inputs.promptSettings),
      skills: inputs.skills && structuredClone(inputs.skills),
      orionContext: inputs.orionContext && { ...inputs.orionContext, sectionIds: [...inputs.orionContext.sectionIds] },
    };
    const expectedAction = options.expectedAction ?? this.snapshot.actionIdentity;
    const temporaryContext = this.durable ? undefined : frozen.readOrionContext?.();
    const execution: RunExecution = {
      controller: new AbortController(), discarded: false, writes: Promise.resolve(),
      dirty: new Map(), lastCheckpointAt: -Infinity,
    };
    this.execution = execution;
    const finishLocalWork = this.app.trackLocalWork();
    this.update({ isProcessing: true, error: null, busyAction: null });
    frozen.onRunningChange?.(true);
    const task = this.execute(execution, frozen, trimmed, { ...options, regenerate }, expectedAction, temporaryContext)
      .finally(async () => {
        finishLocalWork();
        if (this.execution !== execution) return;
        this.execution = undefined;
        this.clearStream();
        if (!this.clearing) this.update({ isProcessing: false, isStreaming: false, busyAction: null });
        frozen.onRunningChange?.(false);
        if (execution.discarded && !this.clearing) {
          this.receive(await chatRunRepository.get(this.thread).catch(() => this.snapshot.run));
        }
        this.refreshObservedTranscript();
        this.app.releaseUnused();
      });
    execution.task = task;
    return task;
  }

  private async execute(
    execution: RunExecution, inputs: SessionInputs, question: string, options: SendOptions,
    expectedAction?: ChatActionIdentity, temporaryContext?: Promise<string[]>,
  ): Promise<boolean> {
    const { signal } = execution.controller;
    let releaseSlot: (() => void) | undefined;
    let stagedReview: (() => ChatReview | undefined) | undefined;
    let accepted = false;
    let failed = false;
    const flushAgentBeforeStart = this.durable && this.thread.panel === 'agent' && (options.regenerate || !!options.replaceId);
    try {
      await this.deleting;
      if (signal.aborted) return false;
      if (options.replaceId && this.snapshot.chatHistory[0]?.id === options.replaceId && this.snapshot.hasOlderMessages) {
        await this.loadBefore();
      }
      if (signal.aborted) return false;
      const history = this.snapshot.chatHistory;
      if (options.expectedTail && history.at(-1)?.id !== options.expectedTail) {
        if (this.durable) this.transcriptRefreshPending = true;
        return false;
      }
      const previousReview = options.retry ? this.snapshot.run?.receipt?.outcome : undefined;
      const sourceIndex = options.retry
        ? history.findIndex((message) => message.id === this.snapshot.run?.sourceMessageId)
        : lastUserMessageIndex(history);
      const editIndex = options.replaceId ? history.findIndex(message => message.id === options.replaceId && message.role === 'user') : -1;
      if (options.replaceId && editIndex < 0) {
        if (this.durable) this.transcriptRefreshPending = true;
        return false;
      }
      const source = options.regenerate ? history[sourceIndex] : {
        id: generateMessageId(), role: 'user' as const, content: question, timestamp: Date.now(),
      };
      if (!source) return false;
      const replaceIndex = options.regenerate ? sourceIndex + 1 : editIndex;
      const fromSeq = replaceIndex < 0 ? undefined : this.sequence.get(history[replaceIndex]?.id);
      let prior = replaceIndex < 0 ? history : history.slice(0, options.regenerate ? sourceIndex : replaceIndex);
      if (this.durable) {
        const expectedUserId = options.regenerate ? source.id : options.replaceId;
        const expectedUserSeq = expectedUserId ? this.sequence.get(expectedUserId) : undefined;
        if (expectedUserId && expectedUserSeq === undefined) {
          this.transcriptRefreshPending = true;
          return false;
        }
        if (flushAgentBeforeStart) await inputs.flushDraft?.();
        if (this.thread.panel === 'orion' || flushAgentBeforeStart) await flushChatOwner(this.thread.ownerType, this.thread.ownerId);
        if (this.thread.panel === 'orion' && this.thread.ownerType === 'lorebook' && inputs.orionContext?.sectionIds.includes('lorebook')) {
          await runLinkedLorebookTransaction(() => lorebookAttachmentService.prepareVaultSource(this.thread.ownerId, {
            createdAt: expectedAction?.ownerCreatedAt,
          }));
        }
        if (signal.aborted) return false;
        execution.row = await chatRunRepository.start(this.thread, this.stored(source), {
          retry: options.retry, replaceFrom: fromSeq,
          expectedUser: expectedUserId && expectedUserSeq !== undefined ? { id: expectedUserId, seq: expectedUserSeq } : undefined,
          expectedTail: options.expectedTail ?? (expectedUserId ? history.at(-1)?.id : undefined),
          expectedConversation: this.durable ? { id: expectedAction?.conversationId } : undefined,
          expectedOwner: expectedAction && { createdAt: expectedAction.ownerCreatedAt },
          expectedRunId: options.expectedRunId,
        });
        if (!execution.row) {
          if (options.expectedTail || expectedUserId) this.transcriptRefreshPending = true;
          this.noteError('This chat is already working in another tab or needs review.');
          return false;
        }
        this.update({ run: execution.row });
        const transcriptRevision = await chatHistoryService.getTranscriptRevision(this.thread);
        const page = await chatHistoryService.loadTail(this.thread);
        const conversationId = await chatHistoryService.getConversationId(this.thread);
        const savedSource = page.messages.at(-1);
        if (savedSource?.id !== source.id || transcriptRevision !== await chatHistoryService.getTranscriptRevision(this.thread)) {
          throw new ChatRunLeaseLost();
        }
        this.transcriptRevision = transcriptRevision;
        this.conversationId = conversationId;
        this.sequence.set(source.id, savedSource.seq);
        this.maxSeq = savedSource.seq;
        const mapped = storedToAgentThread(page.messages.slice(0, -1));
        const firstSaved = page.messages[0];
        const older = firstSaved && prior.some((message) => message.id === firstSaved.id)
          ? prior.filter((message) => (this.sequence.get(message.id) ?? Infinity) < firstSaved.seq)
          : [];
        const olderIds = new Set(older.map((message) => message.id));
        prior = [...older, ...mapped.history];
        for (const [id, seq] of mapped.seqById) this.sequence.set(id, seq);
        this.update({
          toolEventsByMessageId: {
            ...Object.fromEntries(Object.entries(this.snapshot.toolEventsByMessageId).filter(([id]) => olderIds.has(id))),
            ...mapped.toolEventsByMessageId,
          },
          errorByMessageId: {
            ...Object.fromEntries(Object.entries(this.snapshot.errorByMessageId).filter(([id]) => olderIds.has(id))),
            ...mapped.errorByMessageId,
          },
          hasOlderMessages: older.length ? this.snapshot.hasOlderMessages : page.hasMore,
        });
      } else if (fromSeq !== undefined && this.thread.ownerId) {
        await chatHistoryService.deleteFrom(this.thread, fromSeq);
      }
      if (execution.discarded) return false;
      accepted = true;
      options.beforeSend?.();
      this.replaceHistory(prior);
      if (this.durable) this.sequence.set(source.id, this.maxSeq);
      this.commit(source);
      const lookup = inputs.lookupToolNames ?? (this.thread.ownerType === 'character' ? CHARACTER_LOOKUP_TOOLS : LOREBOOK_LOOKUP_TOOLS);
      const config = inputs.aiConfig;
      const sampler = this.thread.panel === 'agent' ? agentSamplerSettings(inputs.samplerSettings) : inputs.samplerSettings;
      const historyForLoop = this.thread.panel === 'agent'
        ? toLoopHistory(prior, this.snapshot.toolEventsByMessageId, lookup, this.snapshot.errorByMessageId,
          keptEditsOptions(inputs.keepEditsInContext ?? false, sampler, config.modelId))
        : [];
      if (this.thread.panel === 'agent') {
        const notices = this.snapshot.errorByMessageId;
        if (Object.keys(notices).length) {
          this.update({ errorByMessageId: {} });
          for (const message of this.snapshot.chatHistory) {
            if (notices[message.id]) this.persist(message);
          }
        }
      }

      if (!signal.aborted && !flushAgentBeforeStart) {
        await inputs.flushDraft?.();
        if (this.durable && this.thread.panel === 'agent') await flushChatOwner(this.thread.ownerType, this.thread.ownerId);
      }
      const prepared = !signal.aborted && this.thread.panel === 'agent' && !inputs.createHost
        ? await prepareOwnerHost(this.thread, config, inputs.skills, execution.row?.ownerBase?.createdAt)
        : undefined;
      stagedReview = prepared?.stagedReview;
      if (!signal.aborted) {
        releaseSlot = await this.app.acquire(signal);
        if (releaseSlot && !signal.aborted) {
          await this.checkpoint(execution, {
            status: 'running', detail: 'Waiting for model', ownerBase: prepared
              ? { ...prepared.revision, attachment: execution.row?.ownerBase?.attachment }
              : execution.row?.ownerBase,
            linkedLorebookId: prepared?.linkedLorebookId,
          }, true);
          if (!signal.aborted) {
            const providerSession = isOpenCodeGoBaseUrl(config.baseUrl)
              ? execution.row ? await chatRunRepository.providerSession(execution.row)
                : this.thread.ownerId ? await chatHistoryService.getOrCreateProviderSessionId(this.thread)
                  : (this.temporaryProviderId ??= createProviderSessionId())
              : undefined;
            if (!signal.aborted) {
              const service = new AIService(config, sampler, inputs.promptSettings, undefined, providerSession);
              execution.service = service;
              if (this.thread.panel === 'orion') {
                await runOrionTurn({
                  service, config, question: source.content, history: prior, signal,
                  readContext: async () => execution.row
                    ? readSavedOrionContext(execution.row, inputs.orionContext)
                    : await temporaryContext ?? [],
                  beforeRequest: () => this.checkBeforeRequest(execution),
                  onStreamStart: () => this.update({ isStreaming: config.enableStreaming ?? true }),
                  onChunk: (chunk) => this.appendChunk(execution, chunk, config.showReasoning ?? true),
                  readStream: () => ({ content: this.content.toString(), reasoning: this.reasoning.toString() }),
                  commit: (message) => { if (!execution.discarded) this.commit(message); },
                });
              } else {
                const host = prepared?.host ?? inputs.createHost?.();
                if (!host) throw new Error('Chat owner is no longer available.');
                const retryHost = previousReview ? {
                  ...host,
                  extraContextChunks: async () => [
                    ...await host.extraContextChunks(),
                    `The previous attempt was interrupted. Its saved review outcome was: ${previousReview} Continue from the current saved state and avoid repeating edits already applied.`,
                  ],
                } : host;
                failed = await this.runAgent(execution, config, sampler, retryHost, source.content, historyForLoop, lookup, stagedReview);
              }
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof ChatConversationChanged) {
        this.transcriptRefreshPending = true;
        this.noteError('The conversation changed while you were editing.');
        return false;
      }
      if (error instanceof ChatRunLeaseLost) this.abortExecution(true);
      if (execution.discarded) return accepted;
      failed = true;
      const message = error instanceof Error && (this.thread.panel === 'agent' || error instanceof AIError)
        ? error.message : 'Failed to get AI response. Please try again.';
      this.noteError(message);
    } finally {
      this.clearPartialTimer();
      if (!execution.discarded && execution.row) {
        try {
          const review = stagedReview?.();
          const proposal = review && reviewChanges(review).length ? review : undefined;
          await this.checkpoint(execution, { partial: undefined, review: proposal }, true);
          // A batch checkpoint precedes the commit so crash recovery always has the transcript.
          let waiting = !!proposal;
          if (proposal && !inputs.requireReview) {
            const result = await saveOwnerReview(execution.row, proposal);
            waiting = result.conflicts;
            if (result.renumbered) this.renumber(result.renumbered);
          }
          await this.checkpoint(execution, {
            status: waiting ? 'needs_review' : failed ? 'failed' : 'completed',
            review: waiting ? proposal : undefined,
            leaseUntil: undefined,
            detail: failed ? 'The chat request failed.' : undefined,
          }, true);
        } catch (error) {
          if (error instanceof ChatRunLeaseLost) this.abortExecution(true);
          else if (!execution.discarded) {
            this.noteError('Could not finish saving this chat. Staged work is recoverable.');
            await this.checkpoint(execution, { leaseUntil: Date.now() }).catch(() => undefined);
          }
        }
      }
      releaseSlot?.();
      if (accepted && !signal.aborted && this.thread.panel === 'agent' && typeof document !== 'undefined') noteRunFinished();
    }
    return accepted;
  }

  private async checkBeforeRequest(execution: RunExecution) {
    if (execution.row) {
      try {
        const latest = await chatRunRepository.guard(execution.row);
        if (latest.cancelRequested) this.abortExecution(false);
      } catch (error) {
        this.abortExecution(true);
        throw error;
      }
    }
    if (execution.controller.signal.aborted) throw new AIError('Request was cancelled', 'unknown');
  }

  private async runAgent(
    execution: RunExecution, config: AIConfig, sampler: SamplerSettings, host: AgentHost, question: string,
    history: AgentMessage[], lookup: ReadonlySet<string>, stagedReview?: () => ChatReview | undefined,
  ): Promise<boolean> {
    const service = execution.service!;
    const signal = execution.controller.signal;
    const streaming = config.enableStreaming ?? true;
    let lastReply: ChatMessage | undefined;
    let stats: ReturnType<typeof accumulateResponseStats> | undefined;
    let timing: { requestStartTime: number; firstTokenTime: number | null } | undefined;
    const partial = () => {
      const content = stripFences(this.content.toString());
      const reasoning = clipCommitReasoning(this.reasoning.toString());
      if (!content && !reasoning) return;
      lastReply = {
        id: generateMessageId(), role: 'assistant', content, reasoning, timestamp: Date.now(), suppressInitialAnimation: true,
        stats: timing && abortResponseStats({ ...timing, modelId: config.modelId, providerId: getProviderSelectionId(config) }),
      };
      this.commit(lastReply);
      this.clearStream();
    };

    const result = await runLoop({
      host, userMessage: question, history,
      isAborted: () => signal.aborted,
      maxInputTokens: AIService.inputTokenBudget(sampler), measurePrompt: estimatePromptTokens,
      toolTokens: estimateToolTokens(host.tools),
      onPrompt: (prompt, tools) => {
        if (!signal.aborted) this.update({ livePromptTokens: estimatePromptTokens(prompt) + tools });
      },
      onChunk: streaming ? (chunk) => this.appendChunk(execution, chunk, config.showReasoning ?? true) : undefined,
      checkpoint: () => this.checkpoint(execution, {
        partial: undefined, review: stagedReview?.(), detail: this.snapshot.busyAction?.toolName,
      }, true),
      complete: withTransientRetry(async (messages, onChunk) => {
        await this.checkBeforeRequest(execution);
        this.clearStream();
        this.update({ busyAction: null, isStreaming: streaming });
        timing = { requestStartTime: Date.now(), firstTokenTime: null };
        const call = timing;
        let acceptingChunks = true;
        const completion = await service.chat(toServiceMessages(messages), undefined, onChunk ? (chunk) => {
          if (!acceptingChunks || signal.aborted) return;
          if (chunk.content || chunk.reasoning) call.firstTokenTime ??= Date.now();
          onChunk(chunk);
        } : undefined, {
          maxTokens: AGENT_MAX_OUTPUT_TOKENS, cachePrompt: true,
          tools: host.tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
        }).finally(() => { acceptingChunks = false; });
        stats = accumulateResponseStats(stats, {
          ...call, firstTokenTime: call.firstTokenTime ?? completion.firstOutputAt ?? null,
          content: completion.content ?? '', reasoning: completion.reasoning,
          modelId: config.modelId, providerId: getProviderSelectionId(config, completion.provider), usage: completion.usage,
        });
        timing = undefined;
        return completion;
      }, { shouldAbort: () => signal.aborted }),
      onEvent: (event) => {
        if (execution.discarded) return;
        switch (event.type) {
          case 'tool_start':
            this.update({ busyAction: { toolName: event.toolName, headers: event.headers } });
            break;
          case 'assistant_text':
            this.clearStream();
            this.update({ busyAction: null, isStreaming: false });
            lastReply = {
              id: generateMessageId(), role: 'assistant', content: stripFences(event.text), reasoning: clipCommitReasoning(event.reasoning),
              timestamp: Date.now(), stats: stats && toResponseStats(stats), suppressInitialAnimation: streaming,
            };
            stats = undefined;
            this.commit(lastReply);
            break;
          case 'tool_result':
            lastReply ??= this.commitAssistant('', undefined, true);
            this.addEvent(lastReply, toAgentToolEvent(event.result, event.action, lookup));
            break;
          case 'error':
            partial();
            this.noteError(event.message, lastReply ?? this.snapshot.chatHistory.at(-1));
            break;
        }
      },
    });
    if (!execution.discarded) {
      if (result.reason === 'abort') partial();
      if (result.reason === 'max_turns') this.noteError(TURN_LIMIT_NOTICE, lastReply);
    }
    return result.reason === 'error';
  }

  private renumber(numbers: ReadonlyMap<number, number>) {
    if (!numbers.size) return;
    for (const message of this.snapshot.chatHistory.slice(lastUserMessageIndex(this.snapshot.chatHistory) + 1)) {
      const events = this.snapshot.toolEventsByMessageId[message.id];
      if (!events) continue;
      const changed = renumberEntryEvents(events, numbers);
      if (changed !== events) {
        this.update({ toolEventsByMessageId: { ...this.snapshot.toolEventsByMessageId, [message.id]: changed } });
        this.persist(message);
      }
    }
  }

  resolveReview = async (expected: ChatReviewIdentity, decisions: ReviewDecisions | null, displayed?: ReviewBase, destination?: 'card-only'): Promise<boolean> => {
    if (!this.durable || this.execution || this.clearing || this.snapshot.isHydrating || !this.ready) return false;
    const execution: RunExecution = {
      controller: new AbortController(), discarded: false, writes: Promise.resolve(),
      dirty: new Map(), lastCheckpointAt: 0,
    };
    this.execution = execution;
    const finishLocalWork = this.app.trackLocalWork();
    const task = (async () => {
      let stale = false;
      try {
        const run = await chatRunRepository.claimReview(this.thread, expected);
        if (!run?.review) {
          stale = true;
          return false;
        }
        execution.row = run;
        const result = await saveOwnerReview(run, run.review, decisions, displayed, destination);
        if (result.conflicts) {
          await this.checkpoint(execution, { leaseUntil: undefined });
          this.noteError(result.cardOnlyRequired
            ? 'Apply to this card only to keep the vault lorebook unchanged.'
            : 'The card or lorebook changed again. Reopen the review and try again.');
          return false;
        }
        if (result.renumbered) this.renumber(result.renumbered);
        const reply = this.snapshot.chatHistory.at(-1);
        if (reply?.role === 'assistant') {
          if (result.outcome) this.addEvent(reply, { toolName: REVIEW_NOTE_TOOL, ok: true, message: result.outcome });
          if (result.expiredEntries) this.addEvent(reply, reviewEntriesExpiredEvent());
          if (result.invalidEntries) this.addEvent(reply, reviewEntriesExpiredEvent(true));
        }
        await this.checkpoint(execution, {
          status: run.interrupted ? 'interrupted' : 'completed', review: undefined,
          leaseUntil: undefined, detail: undefined,
        }, true);
        return true;
      } catch (error) {
        if (error instanceof ChatRunLeaseLost) this.abortExecution(true);
        if (!execution.discarded) this.noteError('Could not save the review. Try again.');
        await this.checkpoint(execution, { leaseUntil: Date.now() }).catch(() => undefined);
        return false;
      } finally {
        finishLocalWork();
        this.execution = undefined;
        if (stale || execution.discarded) {
          this.receive(await chatRunRepository.get(this.thread).catch(() => this.snapshot.run));
        }
        if (stale) {
          this.noteError('This review changed in another tab. Check the current proposal.');
        }
        this.refreshObservedTranscript();
        this.app.releaseUnused();
      }
    })();
    execution.task = task;
    return task;
  };
}

export class AgentSessionService {
  private readonly threads = new Map<string, AgentThread>();
  private readonly activityListeners = new Set<() => void>();
  private rows: ChatRun[] = [];
  private activity: ChatRun[] = [];
  private activeSlots = 0;
  private localWork = 0;
  private readonly waiting: (() => void)[] = [];
  private stopWatch?: () => void;
  private maintenance?: ReturnType<typeof setInterval>;

  private warnBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();

  trackLocalWork(): () => void {
    const eventTarget = typeof window === 'undefined' ? undefined : window;
    if (this.localWork++ === 0) eventTarget?.addEventListener('beforeunload', this.warnBeforeUnload);
    return () => {
      if (--this.localWork === 0) eventTarget?.removeEventListener('beforeunload', this.warnBeforeUnload);
    };
  }

  open(thread: ChatRunThread, durable = true): AgentThread {
    if (!thread.ownerId || !durable) return new AgentThread(thread, this, false);
    const key = chatThreadKey(thread);
    const existing = this.threads.get(key);
    if (existing) return existing;
    const session = new AgentThread(thread, this, true);
    this.threads.set(key, session);
    return session;
  }

  attach(thread: AgentThread, listener: () => void): () => void {
    const key = chatThreadKey(thread.thread);
    if (thread.isDurable) {
      this.threads.set(key, thread);
      thread.receive(this.rows.find((row) => chatThreadKey(row) === key));
    }
    return thread.subscribe(listener);
  }

  releaseUnused() {
    for (const [key, thread] of this.threads) if (thread.canRelease) this.threads.delete(key);
  }

  getActivity = () => this.activity;
  subscribeActivity = (listener: () => void) => {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  };

  start(): () => void {
    this.stopWatch ??= chatRunRepository.watch((rows) => {
      const changed = rows.length !== this.rows.length || rows.some((row, i) => {
        const previous = this.rows[i];
        return previous?.id !== row.id || previous.status !== row.status || previous.detail !== row.detail
          || previous.dismissed !== row.dismissed || previous.ownerName !== row.ownerName;
      });
      this.rows = rows;
      const byKey = new Map(rows.map((row) => [chatThreadKey(row), row]));
      for (const [key, thread] of this.threads) thread.receive(byKey.get(key));
      if (changed) {
        this.activity = rows;
        this.activityListeners.forEach((listener) => listener());
      }
      void this.reconcile();
    }, (error) => console.error('Could not observe chat runs:', error));
    this.maintenance ??= setInterval(() => {
      void Promise.all([...this.threads.values()].map((thread) => thread.keepLease())).then(() => this.reconcile());
    }, CHAT_RUN_HEARTBEAT_MS);
    return () => {
      this.stopWatch?.();
      this.stopWatch = undefined;
      if (this.maintenance !== undefined) clearInterval(this.maintenance);
      this.maintenance = undefined;
    };
  }

  private async reconcile() {
    try {
      for (const row of this.rows) await chatRunRepository.reconcile(row);
      await chatRunRepository.prune(this.rows);
    } catch (error) {
      console.error('Could not reconcile chat runs:', error);
    }
  }

  stop = async (row: ChatRun) => {
    const session = this.threads.get(chatThreadKey(row));
    if (session) await session.stopRun(row.id);
    else await chatRunRepository.requestStop(row, row.id);
  };

  dismiss = (row: ChatRun) => chatRunRepository.dismiss(row, row.id);

  cancelOwner = async (ownerType: ChatRunThread['ownerType'], ownerId: string) => {
    await Promise.all((['agent', 'orion'] as const).map(async (panel) => {
      const thread = { ownerType, ownerId, panel };
      const session = this.threads.get(chatThreadKey(thread));
      if (session) await session.clear(false);
      else {
        const fence = await chatRunRepository.invalidate(thread, false);
        if (fence) await chatRunRepository.clear(thread, false, fence);
      }
    }));
  };

  acquire(signal: AbortSignal): Promise<(() => void) | undefined> {
    return new Promise((resolve) => {
      const cancel = () => {
        const index = this.waiting.indexOf(start);
        if (index >= 0) this.waiting.splice(index, 1);
        resolve(undefined);
      };
      const start = () => {
        signal.removeEventListener('abort', cancel);
        if (signal.aborted) return cancel();
        this.activeSlots += 1;
        resolve(() => {
          this.activeSlots -= 1;
          this.waiting.shift()?.();
        });
      };
      if (signal.aborted || this.activeSlots < MAX_CONCURRENT_RUNS) start();
      else {
        this.waiting.push(start);
        signal.addEventListener('abort', cancel, { once: true });
      }
    });
  }
}

export const agentSessionService = new AgentSessionService();
registerChatOwnerCancellation(agentSessionService.cancelOwner);
