// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { AIChatView } from '../../../src/components/ai/AIChatView';
import type { ChatActionIdentity } from '../../../src/db/chatRunTypes';

afterEach(cleanup);

function renderView(handleAsk: (question: string) => Promise<boolean | void>, initiallyStale = false) {
  function View() {
    const [stale, setStale] = useState(initiallyStale);
    return (
      <AIChatView
        title="Orion"
        emptyTitle="Empty"
        emptyBody=""
        placeholder="Message Orion"
        contextLabels={[]}
        contextEmptyHint=""
        chatHistory={[]}
        isProcessing={false}
        error={null}
        isStreaming={false}
        streamingContent=""
        streamingReasoning=""
        handleAsk={handleAsk}
        staleEdit={stale ? {
          cancel: setText => { setText(''); setStale(false); },
          keepAsNew: () => setStale(false),
        } : undefined}
        handleRegenerate={async () => undefined}
        handleNewChat={() => undefined}
        handleDeleteMessage={() => undefined}
        handleAbort={() => undefined}
        clearError={() => undefined}
      />
    );
  }
  render(<View />);
  return screen.getByPlaceholderText('Message Orion') as HTMLTextAreaElement;
}

async function send(composer: HTMLTextAreaElement, text: string) {
  fireEvent.change(composer, { target: { value: text } });
  await act(async () => {
    fireEvent.keyDown(composer, { key: 'Enter' });
  });
}

describe('AIChatView rejected send', () => {
  it.each(['agent', 'orion'] as const)('holds a %s draft on the conversation it was composed for', async panel => {
    const ask = vi.fn(async () => true);
    const original: ChatActionIdentity = { ownerType: 'character', ownerId: 'card', panel, conversationId: 'original', ownerCreatedAt: 'created' };
    const renderChat = (actionIdentity: ChatActionIdentity) => (
      <AIChatView
        title="Chat" emptyTitle="Empty" emptyBody="" placeholder="Write a question"
        contextLabels={[]} contextEmptyHint="" chatHistory={[]} isProcessing={false}
        error={null} isStreaming={false} streamingContent="" streamingReasoning=""
        actionIdentity={actionIdentity} handleAsk={ask} handleRegenerate={async () => {}}
        handleNewChat={() => {}} handleDeleteMessage={() => {}} handleAbort={() => {}} clearError={() => {}}
      />
    );
    const { rerender } = render(renderChat(original));
    const composer = screen.getByPlaceholderText('Write a question') as HTMLTextAreaElement;
    await send(composer, 'Control question');
    expect(ask).toHaveBeenCalledExactlyOnceWith('Control question', original);
    ask.mockClear();
    fireEvent.change(composer, { target: { value: 'Draft for the original thread' } });
    const replacement = { ...original, conversationId: 'replacement' };
    rerender(renderChat(replacement));
    await act(async () => fireEvent.keyDown(composer, { key: 'Enter' }));
    expect(ask).not.toHaveBeenCalled();
    expect(composer.value).toBe('Draft for the original thread');
    fireEvent.click(screen.getByRole('button', { name: 'Use as new question' }));
    await act(async () => fireEvent.keyDown(composer, { key: 'Enter' }));
    expect(ask).toHaveBeenCalledExactlyOnceWith('Draft for the original thread', replacement);
  });

  it('puts the text back when nothing was sent', async () => {
    const handleAsk = vi.fn(async () => false);
    const composer = renderView(handleAsk);
    await send(composer, '  Rewrite the intro  ');
    expect(handleAsk).toHaveBeenCalledWith('Rewrite the intro');
    expect(composer.value).toBe('  Rewrite the intro  ');
  });

  it('keeps the composer clear after a send', async () => {
    const composer = renderView(vi.fn(async () => undefined));
    await send(composer, 'Rewrite the intro');
    expect(composer.value).toBe('');
  });

  it.each(['Newer text', ''])('preserves subsequent composer edits when a send is rejected (%j)', async newer => {
    let finish!: (sent: boolean) => void;
    const request = new Promise<boolean>(resolve => { finish = resolve; });
    const handleAsk = vi.fn(() => request);
    const composer = renderView(handleAsk);
    await send(composer, 'Submitted draft');
    expect(handleAsk).toHaveBeenCalledOnce();
    fireEvent.change(composer, { target: { value: 'Newer text' } });
    if (!newer) fireEvent.change(composer, { target: { value: '' } });
    composer.setSelectionRange(Math.min(2, newer.length), Math.min(4, newer.length));
    const selection = [composer.selectionStart, composer.selectionEnd];
    await act(async () => finish(false));
    expect(composer.value).toBe(newer);
    expect([composer.selectionStart, composer.selectionEnd]).toEqual(selection);
  });

  it('preserves a stale draft until it is explicitly used as a new question', async () => {
    const handleAsk = vi.fn(async () => true);
    const composer = renderView(handleAsk, true);
    await send(composer, 'Edited text from the previous chat');
    expect(handleAsk).not.toHaveBeenCalled();
    expect(composer.value).toBe('Edited text from the previous chat');
    fireEvent.click(screen.getByRole('button', { name: 'Use as new question' }));
    expect(handleAsk).not.toHaveBeenCalled();
    expect(composer.value).toBe('Edited text from the previous chat');
    await act(async () => fireEvent.keyDown(composer, { key: 'Enter' }));
    expect(handleAsk).toHaveBeenCalledExactlyOnceWith('Edited text from the previous chat');
  });
});
