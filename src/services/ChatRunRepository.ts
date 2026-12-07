import { liveQuery } from 'dexie';
import { characterDb } from '../db';
import { chatRunIsActive, OWNER_REPLACED_NOTICE, REVIEW_ENTRIES_EXPIRED_TOOL, REVIEW_NOTE_TOOL, RUN_INTERRUPTED_TOOL, reviewEntriesExpiredEvent, type ChatActionIdentity, type ChatReviewIdentity, type ChatRun, type ChatRunThread } from '../db/chatRunTypes';
import { lorebookAttachmentIdentity, type StoredChatMessage } from '../db/characterTypes';
import { generateMessageId } from '../components/ai/utils';
import { createProviderSessionId } from './providers/OpenCodeGoProvider';
import { chatHistoryService } from './ChatHistoryService';
import { renumberEntryEvents } from './chatHistoryMap';

export const CHAT_RUN_LEASE_MS = 15_000;
export const CHAT_RUN_HEARTBEAT_MS = 4_000;
export const CHAT_RUN_PARTIAL_LIMIT = 20_000;

export class ChatRunLeaseLost extends Error {}
export class ChatConversationChanged extends Error {}
export interface ChatConversationExpectation { id?: string }

export type ChatRunCheckpoint = Partial<Pick<ChatRun,
  'status' | 'leaseUntil' | 'detail' | 'partial' | 'review' | 'ownerBase' | 'linkedLorebookId' | 'receipt'
>>;

export function runKey(thread: ChatRunThread): [string, string, string] {
  return [thread.ownerType, thread.ownerId, thread.panel];
}

function hasLease(run: ChatRun | undefined): boolean {
  return (run?.leaseUntil ?? 0) > Date.now();
}

function matches(row: ChatRun | undefined, run: ChatRun): row is ChatRun {
  return row?.id === run.id && row.fence === run.fence;
}

function appendExpiredEntriesNotice(reply: StoredChatMessage, receipt: ChatRun['receipt']): void {
  const notices = [
    ...(receipt?.expiredEntries ? [reviewEntriesExpiredEvent()] : []),
    ...(receipt?.invalidEntries ? [reviewEntriesExpiredEvent(true)] : []),
  ].filter(notice => !reply.toolEvents?.some(event =>
    event.toolName === REVIEW_ENTRIES_EXPIRED_TOOL && event.message === notice.message));
  if (notices.length) {
    reply.toolEvents = [...(reply.toolEvents ?? []), ...notices];
  }
}

export class ChatRunRepository {
  watch(next: (rows: ChatRun[]) => void, error: (error: unknown) => void): () => void {
    const subscription = liveQuery(() => characterDb.chatRuns.toArray()).subscribe({ next, error });
    return () => subscription.unsubscribe();
  }

  get(thread: ChatRunThread): Promise<ChatRun | undefined> {
    return characterDb.chatRuns.get(runKey(thread));
  }

  async readActionIdentity(thread: ChatRunThread): Promise<ChatActionIdentity> {
    const owners = thread.ownerType === 'character' ? characterDb.characters : characterDb.lorebooks;
    return characterDb.transaction('r', [owners, characterDb.chatThreads], async () => {
      const owner = await owners.get(thread.ownerId);
      return { ...thread, ownerCreatedAt: owner?.createdAt, conversationId: await chatHistoryService.getConversationId(thread) };
    });
  }

  async start(
    thread: ChatRunThread,
    source: StoredChatMessage,
    options: {
      retry?: boolean;
      replaceFrom?: number;
      expectedTail?: string;
      expectedUser?: { id: string; seq: number };
      expectedConversation?: ChatConversationExpectation;
      expectedOwner?: { createdAt?: string };
      expectedRunId?: string;
    },
  ): Promise<ChatRun | undefined> {
    const owners = thread.ownerType === 'character' ? characterDb.characters : characterDb.lorebooks;
    const characterAgent = thread.ownerType === 'character' && thread.panel === 'agent';
    return characterDb.transaction('rw', [owners, characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads,
      ...(characterAgent ? [characterDb.characterLorebookAttachments] : []),
    ], async () => {
      const owner = await owners.get(thread.ownerId);
      if (!owner) throw new Error('Chat owner is no longer available.');
      if (options.expectedOwner && options.expectedOwner.createdAt !== owner.createdAt) throw new ChatConversationChanged();
      if (options.expectedConversation && options.expectedConversation.id !== await chatHistoryService.getConversationId(thread)) {
        throw new ChatConversationChanged();
      }
      const key = runKey(thread);
      const previous = await characterDb.chatRuns.get(key);
      if (options.expectedRunId && previous?.id !== options.expectedRunId) throw new ChatConversationChanged();
      if (hasLease(previous) || previous?.review || (previous && chatRunIsActive(previous))) return;
      if (options.retry && (!previous?.interrupted || previous.sourceMessageId !== source.id)) return;
      const transcript = () => characterDb.chatMessages.where('[ownerType+ownerId+panel+seq]');
      let last = await transcript().between([...key, 0], [...key, Number.MAX_SAFE_INTEGER], true, true).last();
      const savedSource = await characterDb.chatMessages.get(source.id);
      if (options.expectedTail && last?.id !== options.expectedTail) return;
      if (options.expectedUser) {
        const { id, seq } = options.expectedUser;
        const expected = id === source.id ? savedSource : await characterDb.chatMessages.get(id);
        if (expected?.role !== 'user' || expected.seq !== seq || expected.ownerType !== thread.ownerType
          || expected.ownerId !== thread.ownerId || expected.panel !== thread.panel) return;
      }
      if (savedSource && (
        savedSource.ownerType !== thread.ownerType || savedSource.ownerId !== thread.ownerId || savedSource.panel !== thread.panel
        || (options.replaceFrom === undefined ? last?.id !== source.id : savedSource.seq >= options.replaceFrom)
      )) return;
      if (options.replaceFrom !== undefined) {
        await transcript().between([...key, options.replaceFrom], [...key, Number.MAX_SAFE_INTEGER], true, true).delete();
        last = await transcript().between([...key, 0], [...key, options.replaceFrom], true, false).last();
      }
      if (!savedSource) await chatHistoryService.putInTransaction({ ...source, seq: (last?.seq ?? 0) + 1 });
      else if (options.replaceFrom !== undefined) await chatHistoryService.advanceTranscriptInTransaction(thread);
      const now = Date.now();
      const attachment = characterAgent
        ? lorebookAttachmentIdentity(await characterDb.getCharacterLorebookAttachments(thread.ownerId))
        : undefined;
      const run: ChatRun = {
        ...thread,
        id: generateMessageId(),
        fence: generateMessageId(),
        ownerName: owner.name,
        ownerBase: { createdAt: owner.createdAt, updatedAt: owner.updatedAt, attachment },
        sourceMessageId: source.id,
        status: 'queued',
        attempt: options.retry ? (previous?.attempt ?? 0) + 1 : 1,
        sequence: 0,
        createdAt: now,
        updatedAt: now,
        leaseUntil: now + CHAT_RUN_LEASE_MS,
      };
      await characterDb.chatRuns.put(run);
      return run;
    });
  }

  async guard(run: ChatRun, allowCancelled = true): Promise<ChatRun> {
    const row = await this.get(run);
    if (!matches(row, run) || !hasLease(row) || (!allowCancelled && row.cancelRequested)) {
      throw new ChatRunLeaseLost();
    }
    return row;
  }

  async checkpoint(run: ChatRun, patch: ChatRunCheckpoint, messages: StoredChatMessage[] = []): Promise<ChatRun> {
    return characterDb.transaction('rw', [characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads], async () => {
      const current = await this.guard(run);
      for (const message of messages) await chatHistoryService.putInTransaction(message);
      const updated = { ...current, ...patch, sequence: current.sequence + 1, updatedAt: Date.now() };
      if (current.cancelRequested && patch.status === 'running') updated.status = 'stopping';
      await characterDb.chatRuns.put(updated);
      return updated;
    });
  }

  async heartbeat(run: ChatRun): Promise<ChatRun> {
    return characterDb.transaction('rw', characterDb.chatRuns, async () => {
      const row = await this.guard(run);
      const renewed = { ...row, leaseUntil: Date.now() + CHAT_RUN_LEASE_MS };
      await characterDb.chatRuns.put(renewed);
      return renewed;
    });
  }

  async providerSession(run: ChatRun): Promise<string> {
    return characterDb.transaction('rw', [characterDb.chatRuns, characterDb.chatThreads], async () => {
      await this.guard(run, false);
      const key = runKey(run);
      const saved = await characterDb.chatThreads.get(key);
      if (saved?.providerSessionId) return saved.providerSessionId;
      const providerSessionId = createProviderSessionId();
      await characterDb.chatThreads.put({
        ...saved,
        ownerType: run.ownerType, ownerId: run.ownerId, panel: run.panel, providerSessionId,
      });
      return providerSessionId;
    });
  }

  async requestStop(thread: ChatRunThread, id: string): Promise<boolean> {
    return characterDb.transaction('rw', characterDb.chatRuns, async () => {
      const row = await this.get(thread);
      if (row?.id !== id || !chatRunIsActive(row)) return false;
      await characterDb.chatRuns.put({ ...row, status: 'stopping', cancelRequested: true, updatedAt: Date.now() });
      return true;
    });
  }

  async claimReview(thread: ChatRunThread, expected: ChatReviewIdentity): Promise<ChatRun | undefined> {
    return characterDb.transaction('rw', characterDb.chatRuns, async () => {
      const row = await this.get(thread);
      if (row?.status !== 'needs_review' || row.id !== expected.id || row.sequence !== expected.sequence
        || !row.review || row.receipt || hasLease(row)) return;
      const claimed = { ...row, fence: generateMessageId(), leaseUntil: Date.now() + CHAT_RUN_LEASE_MS };
      await characterDb.chatRuns.put(claimed);
      return claimed;
    });
  }

  async reconcile(candidate: ChatRun): Promise<void> {
    if (hasLease(candidate) || (!chatRunIsActive(candidate) && !candidate.leaseUntil)) return;
    await characterDb.transaction('rw', [characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads], async () => {
      const row = await this.get(candidate);
      if (!matches(row, candidate) || hasLease(row) || (!chatRunIsActive(row) && !row.leaseUntil)) return;
      if (row.clearRequest) {
        await this.clearRows(row, row.clearRequest.transcript, row);
        return;
      }
      if (row.status === 'needs_review' && !row.receipt) {
        await characterDb.chatRuns.put({ ...row, leaseUntil: undefined });
        return;
      }
      const now = Date.now();
      const reply = await this.recoverReply(row, now);
      if (reply && row.receipt?.outcome) {
        reply.toolEvents = [...(reply.toolEvents ?? []), {
          toolName: REVIEW_NOTE_TOOL, ok: true, message: row.receipt.outcome,
        }];
      } else if (reply && !row.receipt) {
        reply.toolEvents = [...(reply.toolEvents ?? []), {
          toolName: RUN_INTERRUPTED_TOOL, ok: false,
          message: row.review ? 'The request was interrupted. Its staged edits are ready for review.' : 'The request was interrupted.',
        }];
      }
      if (reply) {
        appendExpiredEntriesNotice(reply, row.receipt);
        await chatHistoryService.putInTransaction(reply);
      }
      await characterDb.chatRuns.put({
        ...row,
        status: row.receipt && !row.interrupted ? 'completed' : row.review && !row.receipt ? 'needs_review' : 'interrupted',
        interrupted: row.interrupted || !row.receipt,
        partial: undefined,
        review: row.receipt ? undefined : row.review,
        leaseUntil: undefined,
        updatedAt: now,
      });
    });
  }

  async saveLegacyNotice(reply: StoredChatMessage, source: string): Promise<void> {
    await characterDb.transaction('rw', [characterDb.chatMessages, characterDb.chatRuns, characterDb.chatThreads], async () => {
      if (!(await characterDb.chatMessages.get(source)) || (await this.get(reply))) return;
      const saved = await characterDb.chatMessages.get(reply.id);
      if (saved?.toolEvents?.some((event) => event.toolName === RUN_INTERRUPTED_TOOL)) return;
      const sameSeq = await characterDb.chatMessages.where('[ownerType+ownerId+panel+seq]').equals([...runKey(reply), reply.seq]).first();
      if (sameSeq && sameSeq.id !== reply.id) return;
      await chatHistoryService.putInTransaction(reply);
    });
  }

  async truncate(thread: ChatRunThread, id: string, fromSeq: number): Promise<boolean> {
    return characterDb.transaction('rw', [characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads], async () => {
      const row = await this.get(thread);
      if (hasLease(row) || row?.review || (row && chatRunIsActive(row))) return false;
      const message = await characterDb.chatMessages.get(id);
      if (message?.ownerType !== thread.ownerType || message.ownerId !== thread.ownerId
        || message.panel !== thread.panel || message.seq !== fromSeq) return false;
      await characterDb.chatMessages.where('[ownerType+ownerId+panel]').equals(runKey(thread))
        .and((message) => message.seq >= fromSeq).delete();
      await chatHistoryService.advanceTranscriptInTransaction(thread);
      if (row && !(await characterDb.chatMessages.get(row.sourceMessageId))) {
        await characterDb.chatRuns.delete(runKey(thread));
      }
      return true;
    });
  }

  async invalidateOwnerInTransaction(ownerType: ChatRunThread['ownerType'], ownerId: string): Promise<void> {
    for (const panel of ['agent', 'orion'] as const) {
      const thread = { ownerType, ownerId, panel };
      const row = await this.get(thread);
      if (row) await this.clearRows(thread, row.clearRequest?.transcript === true, row);
    }
  }

  async invalidate(thread: ChatRunThread, transcript: boolean, expectedConversation?: ChatConversationExpectation): Promise<string | undefined> {
    return characterDb.transaction('rw', [characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads], async () => {
      if (expectedConversation && expectedConversation.id !== await chatHistoryService.getConversationId(thread)) {
        throw new ChatConversationChanged();
      }
      const row = await this.get(thread);
      if (!row) {
        await this.clearRows(thread, transcript);
        return undefined;
      }
      if (!transcript && !row.review && !row.leaseUntil && !chatRunIsActive(row)) {
        await this.clearRows(thread, false);
        return undefined;
      }
      const fence = row.clearRequest ? row.fence : generateMessageId();
      await characterDb.chatRuns.put({
        ...row,
        status: 'stopping',
        fence,
        cancelRequested: true,
        clearRequest: { transcript: transcript || row.clearRequest?.transcript === true },
        leaseUntil: Date.now() + CHAT_RUN_LEASE_MS,
        updatedAt: Date.now(),
      });
      return fence;
    });
  }

  async clear(thread: ChatRunThread, transcript: boolean, fence?: string): Promise<void> {
    await characterDb.transaction('rw', [characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads], async () => {
      const row = await this.get(thread);
      if (fence && row?.fence !== fence) return;
      await this.clearRows(thread, transcript || row?.clearRequest?.transcript === true, row);
    });
  }

  private async clearRows(thread: ChatRunThread, transcript: boolean, row?: ChatRun): Promise<void> {
    if (!transcript && row && (row.review || chatRunIsActive(row) || row.leaseUntil)) {
      const reply = await this.recoverReply(row, Date.now());
      if (reply) {
        const events = (reply.toolEvents ?? []).filter((event) => event.toolName !== RUN_INTERRUPTED_TOOL);
        const outcome = row.receipt?.outcome ?? (row.receipt?.ownerRevision
          ? 'The changes from this run were saved before the owner was replaced.' : undefined);
        if (outcome && !events.some((event) => event.toolName === REVIEW_NOTE_TOOL && event.message === outcome)) {
          events.push({ toolName: REVIEW_NOTE_TOOL, ok: true, message: outcome });
        }
        if (!row.receipt?.ownerRevision) {
          events.push({ toolName: RUN_INTERRUPTED_TOOL, ok: false, message: OWNER_REPLACED_NOTICE });
        }
        reply.toolEvents = events;
        appendExpiredEntriesNotice(reply, row.receipt);
        await chatHistoryService.putInTransaction(reply);
      }
    }
    const key = runKey(thread);
    await characterDb.chatRuns.delete(key);
    if (transcript) {
      await chatHistoryService.clearInTransaction(thread);
    }
  }

  private async recoverReply(row: ChatRun, timestamp: number): Promise<StoredChatMessage | undefined> {
    const source = await characterDb.chatMessages.get(row.sourceMessageId);
    if (!source) return;
    const key = runKey(row);
    const replies = characterDb.chatMessages.where('[ownerType+ownerId+panel+seq]')
      .between([...key, source.seq], [...key, Number.MAX_SAFE_INTEGER], false, true);
    const renumbered = new Map(row.receipt?.renumbered);
    let tail: StoredChatMessage | undefined;
    if (renumbered.size) {
      const completed = await replies.toArray();
      for (const message of completed) {
        if (!message.toolEvents) continue;
        const events = renumberEntryEvents(message.toolEvents, renumbered);
        if (events === message.toolEvents) continue;
        message.toolEvents = events;
        await chatHistoryService.putInTransaction(message);
      }
      tail = completed.at(-1);
    } else {
      tail = await replies.last();
    }
    return row.partial || !tail ? {
      ownerType: row.ownerType, ownerId: row.ownerId, panel: row.panel,
      seq: (tail?.seq ?? source.seq) + 1, id: `${row.id}:recovered`,
      role: 'assistant', content: row.partial?.content ?? '', reasoning: row.partial?.reasoning, timestamp,
    } : tail;
  }

  async dismiss(thread: ChatRunThread, id: string): Promise<void> {
    await characterDb.transaction('rw', characterDb.chatRuns, async () => {
      const row = await this.get(thread);
      if (row?.id !== id || chatRunIsActive(row) || row.review || row.dismissed) return;
      await characterDb.chatRuns.put({ ...row, dismissed: true });
    });
  }

  async prune(rows: ChatRun[]): Promise<void> {
    const terminal = rows.filter((row) => !chatRunIsActive(row) && !row.review && !row.leaseUntil)
      .sort((left, right) => right.updatedAt - left.updatedAt);
    const expired = terminal.slice(100);
    if (!expired.length) return;
    await characterDb.transaction('rw', characterDb.chatRuns, async () => {
      for (const candidate of expired) {
        const row = await this.get(candidate);
        if (matches(row, candidate) && row.updatedAt === candidate.updatedAt && !row.leaseUntil) {
          await characterDb.chatRuns.delete(runKey(row));
        }
      }
    });
  }
}

export const chatRunRepository = new ChatRunRepository();
