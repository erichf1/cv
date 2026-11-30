// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, DEFAULT_SPELLCHECK_SETTINGS } from '../../../src/db/characterTypes';
import { useAIEditor } from '../../../src/hooks/useAIEditor';
import { createLocale, LocaleContext } from '../../../src/i18n/localeContext';
import type { Language } from '../../../src/i18n/languages';
import { AIService } from '../../../src/services/AIService';

const english = createLocale('en');
const korean = createLocale('ko');
const setSelectedText = vi.fn();
const spellcheck = { ...DEFAULT_SPELLCHECK_SETTINGS, enabled: false };

function Editor() {
  const { editorRef } = useAIEditor({
    value: 'Original.',
    placeholder: 'Write entry content...',
    setSelectedText,
    aiConfig: { ...DEFAULT_SETTINGS.ai, modelId: 'test-model', enableStreaming: true },
    samplerSettings: DEFAULT_SETTINGS.sampler,
    promptSettings: DEFAULT_SETTINGS.prompts,
    getContextContent: () => [],
    contextSectionIds: [],
    spellcheck,
  });
  return <div ref={editorRef} />;
}

function localizedEditor(language: Language) {
  return <LocaleContext.Provider value={language === 'en' ? english : korean}><Editor /></LocaleContext.Provider>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('updates CodeMirror labels while preserving a request and its pending result', async () => {
  // CodeMirror measures DOM ranges, which jsdom does not lay out.
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const emptyRect = document.createElement('div').getBoundingClientRect();
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => emptyRect },
  });

  let finishRequest!: (result: { content: string }) => void;
  const reply = new Promise<{ content: string }>((resolve) => { finishRequest = resolve; });
  const request = vi.spyOn(AIService.prototype, 'runTextOperation').mockReturnValue(reply);
  const abort = vi.spyOn(AIService.prototype, 'abort');
  const { container, rerender } = render(localizedEditor('en'));
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  const panel = container.querySelector('.ai-toolbar-panel');
  act(() => view.dispatch({ selection: { anchor: 0, head: 9 } }));
  fireEvent.click(container.querySelector('.ai-toolbar-btn-expand')!);
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  expect(view.state.readOnly).toBe(true);

  rerender(localizedEditor('ko'));
  expect(container.querySelector('.ai-toolbar-panel')).toBe(panel);
  expect(panel?.textContent).toContain(korean.t('Stop'));
  expect(abort).not.toHaveBeenCalled();
  await act(async () => finishRequest({ content: 'Updated.' }));
  expect(panel?.textContent).toContain(korean.t('Accept'));

  rerender(localizedEditor('en'));
  expect(view.state.readOnly).toBe(true);
  expect(panel?.textContent).toContain('Accept');
  expect(abort).not.toHaveBeenCalled();
  fireEvent.click([...container.querySelectorAll('button')].find((button) => button.textContent?.includes('✓ Accept'))!);
  expect(view.state.doc.toString()).toBe('Updated.');
  expect(view.state.readOnly).toBe(false);
});
