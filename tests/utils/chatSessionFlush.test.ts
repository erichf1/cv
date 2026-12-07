// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginChatEditorOpen, cancelChatOwner, ChatEditorHandoffSuperseded, completeChatEditorHandoff, flushChatOwner,
  invalidateChatEditorOpens, registerChatEditor, registerChatOwnerCancellation, releaseChatEditors, runChatEditorOpen,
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

  it('locks the editor for the local flush without consuming separately queued deliveries', async () => {
    const root = document.createElement('div');
    const full = vi.fn();
    const local = vi.fn(() => expect(root.hasAttribute('inert')).toBe(true));
    unregisters.push(registerChatEditor('lorebook', 'id', full, () => root, local));
    const prepare = vi.fn(async () => root.hasAttribute('inert'));
    expect(await completeChatEditorHandoff(prepare, vi.fn(), { flush: 'local' })).toBe(true);
    expect(local).toHaveBeenCalledOnce();
    expect(full).not.toHaveBeenCalled();
  });

  it('rejects a superseded request before flushing or writing', async () => {
    const earlier = beginChatEditorOpen();
    const later = beginChatEditorOpen();
    const flush = vi.fn();
    unregisters.push(registerChatEditor('lorebook', 'id', flush));
    const prepare = vi.fn(async () => true);
    const publish = vi.fn();
    await expect(completeChatEditorHandoff(prepare, publish, { request: earlier })).rejects.toBeInstanceOf(ChatEditorHandoffSuperseded);
    expect(flush).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    await expect(completeChatEditorHandoff(prepare, publish, { request: later })).resolves.toBe(true);
    expect(publish).toHaveBeenCalledOnce();
  });

  it('expires a failed preflight if navigation replaced its route', async () => {
    let reject: (error: Error) => void = () => undefined;
    const read = new Promise<void>((_, onFailure) => { reject = onFailure; });
    const request = runChatEditorOpen(() => read);
    invalidateChatEditorOpens();
    reject(new Error('A discarded read failed'));
    await expect(request).rejects.toBeInstanceOf(ChatEditorHandoffSuperseded);
    await expect(runChatEditorOpen(async () => { throw new Error('Live read failure'); }))
      .rejects.toThrow('Live read failure');
  });
});
