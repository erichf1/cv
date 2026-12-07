import type { CharacterReviewPayload, LorebookReviewPayload } from '../agent';
import type { ChatOwnerType, ChatPanel, LorebookAttachmentIdentity } from './characterTypes';

export type ChatRunStatus = 'queued' | 'running' | 'stopping' | 'needs_review' | 'completed' | 'failed' | 'interrupted';
export type ChatReview =
  | { kind: 'character'; payload: CharacterReviewPayload }
  | { kind: 'lorebook'; payload: LorebookReviewPayload };

export interface ChatRunThread {
  ownerType: ChatOwnerType;
  ownerId: string;
  panel: ChatPanel;
}

export interface ChatActionIdentity extends ChatRunThread {
  conversationId?: string;
  ownerCreatedAt?: string;
}

export function sameChatActionIdentity(left: ChatActionIdentity, right: ChatActionIdentity): boolean {
  return left.ownerType === right.ownerType && left.ownerId === right.ownerId && left.panel === right.panel
    && left.conversationId === right.conversationId && left.ownerCreatedAt === right.ownerCreatedAt;
}

export type ChatReviewIdentity = Pick<ChatRun, 'id' | 'sequence'>;

export interface ChatRun extends ChatRunThread {
  id: string;
  ownerName: string;
  status: ChatRunStatus;
  attempt: number;
  fence: string;
  leaseUntil?: number;
  cancelRequested?: boolean;
  clearRequest?: { transcript: boolean };
  createdAt: number;
  updatedAt: number;
  sourceMessageId: string;
  sequence: number;
  ownerBase?: { createdAt: string; updatedAt: string; attachment?: LorebookAttachmentIdentity | null };
  linkedLorebookId?: string;
  partial?: { content: string; reasoning?: string };
  review?: ChatReview;
  receipt?: { runId: string; ownerRevision?: string; outcome?: string; expiredEntries?: boolean; invalidEntries?: boolean; renumbered?: [number, number][] };
  interrupted?: boolean;
  detail?: string;
  dismissed?: boolean;
}

export function chatRunIsActive(run: Pick<ChatRun, 'status'>): boolean {
  return run.status === 'queued' || run.status === 'running' || run.status === 'stopping';
}

export const REVIEW_NOTE_TOOL = 'review_outcome';
export const REVIEW_ENTRIES_EXPIRED_TOOL = 'review_entries_expired';
export const REVIEW_ENTRIES_EXPIRED_NOTICE = 'Some lorebook edits were skipped because the original entries could not be matched.';
export const REVIEW_ENTRIES_INVALID_NOTICE = 'Some lorebook edits were skipped because the current entries could not accept those changes.';
export const RUN_INTERRUPTED_TOOL = 'run_interrupted';
export const OWNER_REPLACED_NOTICE = 'The owner was replaced. Staged changes from this run were discarded.';

export function reviewEntriesExpiredEvent(invalid = false) {
  return {
    toolName: REVIEW_ENTRIES_EXPIRED_TOOL,
    ok: false,
    message: invalid ? REVIEW_ENTRIES_INVALID_NOTICE : REVIEW_ENTRIES_EXPIRED_NOTICE,
  };
}
