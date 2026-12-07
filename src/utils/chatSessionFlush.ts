import { flushSync } from 'react-dom';
import type { ChatOwnerType } from '../db/characterTypes';

type Flush = () => void | Promise<void>;
type Cancel = (type: ChatOwnerType, id: string) => Promise<void>;

const editors = new Map<string, { flush: Flush; root?: () => HTMLElement | null }>();
let handoffQueue: Promise<unknown> = Promise.resolve();
let cancel: Cancel | undefined;

export function registerChatEditor(type: ChatOwnerType, id: string, flush: Flush, root?: () => HTMLElement | null): () => void {
  const key = `${type}:${id}`;
  const editor = { flush, root };
  editors.set(key, editor);
  return () => {
    if (editors.get(key) === editor) editors.delete(key);
  };
}

export async function flushChatOwner(type: ChatOwnerType, id: string): Promise<void> {
  await editors.get(`${type}:${id}`)?.flush();
}

export async function releaseChatEditors(): Promise<void> {
  await Promise.all([...editors.values()].map(({ flush }) => flush()));
}

export function completeChatEditorHandoff<T>(
  prepare: () => Promise<T>, commit: (prepared: T) => void, flush = true,
): Promise<T> {
  const handoff = handoffQueue.then(async () => {
    const roots = new Set<HTMLElement>();
    for (const editor of editors.values()) {
      const root = editor.root?.();
      if (!root || root.hasAttribute('inert')) continue;
      root.setAttribute('inert', '');
      roots.add(root);
    }
    try {
      if (flush) await releaseChatEditors();
      const prepared = await prepare();
      flushSync(() => commit(prepared));
      return prepared;
    } finally {
      for (const root of roots) root.removeAttribute('inert');
    }
  });
  handoffQueue = handoff.catch(() => undefined);
  return handoff;
}

export function registerChatOwnerCancellation(handler: Cancel): void {
  cancel = handler;
}

export async function cancelChatOwner(type: ChatOwnerType, id: string): Promise<void> {
  await cancel?.(type, id);
}
