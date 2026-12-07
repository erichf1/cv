import { flushSync } from 'react-dom';
import type { ChatOwnerType } from '../db/characterTypes';

type Flush = () => void | Promise<void>;
type Cancel = (type: ChatOwnerType, id: string) => Promise<void>;
type AcceptOpen = <T>(transaction: (prepare: () => Promise<T>) => Promise<T>, prepare: () => Promise<T>) => Promise<T>;

export interface ChatEditorOpenRequest {
  isCurrent(): boolean;
  assertCurrent(): void;
}

export class ChatEditorHandoffSuperseded extends Error {
  constructor() {
    super('A newer workspace request superseded this open.');
  }
}

const editors = new Map<string, { flush: Flush; root?: () => HTMLElement | null; flushLocal?: Flush }>();
let handoffQueue: Promise<unknown> = Promise.resolve();
let latestOpenRequest: ChatEditorOpenRequest | undefined;
let cancel: Cancel | undefined;

export function beginChatEditorOpen(): ChatEditorOpenRequest {
  const request = {
    isCurrent: () => latestOpenRequest === request,
    assertCurrent() {
      if (!request.isCurrent()) throw new ChatEditorHandoffSuperseded();
    },
  };
  latestOpenRequest = request;
  return request;
}

export function invalidateChatEditorOpens(): void {
  latestOpenRequest = undefined;
}

export async function runChatEditorOpen<T>(operation: (request: ChatEditorOpenRequest) => Promise<T>): Promise<T> {
  const request = beginChatEditorOpen();
  try {
    return await operation(request);
  } catch (error) {
    request.assertCurrent();
    throw error;
  }
}

export function registerChatEditor(
  type: ChatOwnerType, id: string, flush: Flush, root?: () => HTMLElement | null, flushLocal?: Flush,
): () => void {
  const key = `${type}:${id}`;
  const editor = { flush, root, flushLocal };
  editors.set(key, editor);
  return () => {
    if (editors.get(key) === editor) editors.delete(key);
  };
}

export async function flushChatOwner(type: ChatOwnerType, id: string): Promise<void> {
  await editors.get(`${type}:${id}`)?.flush();
}

export async function releaseChatEditors(mode: 'all' | 'local' = 'all'): Promise<void> {
  await Promise.all([...editors.values()].map(({ flush, flushLocal }) => (mode === 'local' && flushLocal ? flushLocal : flush)()));
}

export function enqueueChatEditorHandoff<T>(
  request: ChatEditorOpenRequest, operation: () => T | Promise<T>,
): Promise<T> {
  const handoff = handoffQueue.then(() => {
    request.assertCurrent();
    return operation();
  });
  handoffQueue = handoff.catch(() => undefined);
  return handoff;
}

export function completeChatEditorHandoff<T>(
  prepare: (acceptOpen: AcceptOpen) => Promise<T>,
  commit: (prepared: T) => void,
  { request = beginChatEditorOpen(), flush = 'all' }: { request?: ChatEditorOpenRequest; flush?: 'all' | 'local' } = {},
): Promise<T> {
  return enqueueChatEditorHandoff(request, async () => {
    const roots = new Set<HTMLElement>();
    for (const editor of editors.values()) {
      const root = editor.root?.();
      if (!root || root.hasAttribute('inert')) continue;
      root.setAttribute('inert', '');
      roots.add(root);
    }
    let accepted = false;
    const acceptOpen: AcceptOpen = async (transaction, write) => {
      const prepared = await transaction(async () => {
        request.assertCurrent();
        const value = await write();
        // Passing this check reserves publication if the transaction commits.
        request.assertCurrent();
        return value;
      });
      accepted = true;
      return prepared;
    };
    try {
      await releaseChatEditors(flush);
      request.assertCurrent();
      const prepared = await prepare(acceptOpen);
      if (!accepted) request.assertCurrent();
      flushSync(() => commit(prepared));
      return prepared;
    } catch (error) {
      request.assertCurrent();
      throw error;
    } finally {
      for (const root of roots) root.removeAttribute('inert');
    }
  });
}

export function registerChatOwnerCancellation(handler: Cancel): void {
  cancel = handler;
}

export async function cancelChatOwner(type: ChatOwnerType, id: string): Promise<void> {
  await cancel?.(type, id);
}
