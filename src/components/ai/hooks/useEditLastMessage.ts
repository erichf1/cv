import { useCallback, useMemo, useState } from 'react';
import type { ChatMessage } from '../types';
import { lastUserMessageIndex } from '../utils';

type SetComposerText = (text: string) => void;

/**
 * Edit on the last user message. Nothing is trimmed until the edited text is
 * sent, so a stray click or Cancel loses nothing.
 */
export function useEditLastMessage(
  chatHistory: ChatMessage[],
  deleteMessage: (messageId: string) => void,
) {
  const [edit, setEdit] = useState<{ id: string; tail: string } | null>(null);
  const lastUserIndex = useMemo(() => lastUserMessageIndex(chatHistory), [chatHistory]);
  const lastUserId = lastUserIndex >= 0 ? chatHistory[lastUserIndex].id : null;
  const tailId = chatHistory.at(-1)?.id;
  const editIsStale = !!edit && (edit.id !== lastUserId || edit.tail !== tailId);

  const startEdit = useCallback((message: ChatMessage, setComposerText: SetComposerText) => {
    setComposerText(message.content);
    setEdit({ id: message.id, tail: tailId ?? message.id });
  }, [tailId]);

  const cancelEdit = useCallback((setComposerText: SetComposerText) => {
    setComposerText('');
    setEdit(null);
  }, []);

  const commitEdit = useCallback(() => {
    if (!edit || editIsStale) return;
    deleteMessage(edit.id);
    setEdit(null);
  }, [deleteMessage, edit, editIsStale]);

  const finishEdit = useCallback(() => setEdit(null), []);

  return { lastUserIndex, editingId: edit?.id ?? null, editingTail: edit?.tail, editIsStale, startEdit, cancelEdit, commitEdit, finishEdit };
}
