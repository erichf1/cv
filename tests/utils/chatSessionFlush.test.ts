// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelChatOwner, completeChatEditorHandoff, flushChatOwner, registerChatEditor, registerChatOwnerCancellation, releaseChatEditors,
} from '../../src/utils/chatSessionFlush';

describe('chat editor bridge', () => {
  const unregisters: Array<() => void> = [];

  afterEach(() => {
    while (unregisters.length > 0) unregisters.pop()?.();
  });

  it('flushes only the requested owner before a run reads its draft', async () => {
    const card = vi.fn(async () => undefined);
    const book = vi.fn(async () => undefined);
    unregisters.push(registerChatEditor('character', 'id', card), registerChatEditor('lorebook', 'id', book));

    await flushChatOwner('character', 'id');
    expect(card).toHaveBeenCalledOnce();
    expect(book).not.toHaveBeenCalled();
  });

  it('releases registered editor drafts independently of cancellation', async () => {
    const cancel = vi.fn(async () => undefined);
    const card = vi.fn(async () => undefined);
    const book = vi.fn(async () => undefined);
    registerChatOwnerCancellation(cancel);
    const unregister = registerChatEditor('character', 'id', card);
    unregisters.push(unregister, registerChatEditor('lorebook', 'id', book));
    unregister();

    await releaseChatEditors();
    expect(book).toHaveBeenCalledOnce();
    expect(card).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();

    await cancelChatOwner('character', 'id');
    expect(cancel).toHaveBeenCalledWith('character', 'id');
    expect(book).toHaveBeenCalledOnce();
  });

  it('keeps the outgoing editor inert through the final flush and handoff', async () => {
    const root = document.createElement('div');
    const assertLocked = () => expect(root.hasAttribute('inert')).toBe(true);
    const flush = vi.fn(assertLocked);
    unregisters.push(registerChatEditor('lorebook', 'id', flush, () => root));
    const commit = vi.fn(assertLocked);
    expect(await completeChatEditorHandoff(async () => {
      assertLocked();
      return 'opened';
    }, commit)).toBe('opened');
    expect(flush).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith('opened');
    expect(root.hasAttribute('inert')).toBe(false);
  });
});
