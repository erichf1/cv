// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CharacterWorkspace } from '../../../src/components/workspace/CharacterWorkspace';

vi.mock('../../../src/context', () => {
  const currentCharacter = { id: 'card', name: '한별', data: { spec: { name: '한별' } } };
  const editor = {
    currentCharacter,
    activeSection: 'description',
    setActiveSection: vi.fn(),
    visibleSections: [],
    customContextMeta: { enabled: false, charLength: 0 },
    defaultChatPanel: 'agent',
  };
  return {
    CharacterEditorProvider: ({ children }: { children: ReactNode }) => children,
    useCharacterContext: () => ({ currentCharacter }),
    useCharacterEditorContext: () => editor,
  };
});

function Chat({ headerLeading, onClose, onOpenTarget }: {
  headerLeading: ReactNode;
  onClose: () => void;
  onOpenTarget?: (target: { type: 'field'; id: 'description' }) => void;
}) {
  return (
    <>
      {headerLeading}
      <textarea aria-label="Composer" />
      {onOpenTarget && <button type="button" onClick={() => onOpenTarget({ type: 'field', id: 'description' })}>Open description</button>}
      <button type="button" onClick={onClose}>Close AI chat</button>
    </>
  );
}

function OrionChat(props: Parameters<typeof Chat>[0]) {
  return <Chat {...props} />;
}

vi.mock('../../../src/agent', () => ({ CharacterAgentChat: Chat, useAgentActivity: () => false }));
vi.mock('../../../src/components/ai/AIChatPanel', () => ({ AIChatPanel: OrionChat }));
vi.mock('../../../src/components/ai/ContextPanel', () => ({ ContextPanel: () => null }));
vi.mock('../../../src/components/editor/SectionEditor', () => ({
  SectionEditor: () => <div className="cm-content" aria-label="Description editor" tabIndex={0} />,
}));
vi.mock('../../../src/components/settings/CharacterSettingsPanel', () => ({ CharacterSettingsPanel: () => null }));
vi.mock('../../../src/components/history/CharacterHistoryModal', () => ({ CharacterHistoryModal: () => null }));
vi.mock('../../../src/components/editor/FindReplaceModal', () => ({ FindReplaceModal: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderAtWidth(width: number) {
  vi.stubGlobal('matchMedia', vi.fn((query) => ({
    matches: query === '(width < 1024px)' && width < 1024,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
  return render(<CharacterWorkspace />);
}

describe('CharacterWorkspace chat panel', () => {
  it('contains keyboard focus in mobile Agent and returns to the opener on close', () => {
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue({ length: 1 } as DOMRectList);
    renderAtWidth(320);
    const trigger = screen.getByTitle('Toggle Ask AI Panel');
    const panel = document.getElementById(trigger.getAttribute('aria-controls')!);
    expect(panel?.hasAttribute('inert')).toBe(true);
    expect(screen.queryByLabelText('Composer')).toBeNull();

    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Character agent' });
    const close = within(dialog).getByRole('button', { name: 'Close AI chat' });
    expect(dialog).toBe(panel);
    expect(document.activeElement).toBe(dialog);
    expect(trigger.closest('[inert]')).toBeTruthy();

    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab' });
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Orion' }));

    const composer = within(dialog).getByRole('textbox');
    composer.focus();
    fireEvent.keyDown(composer, { key: 'Escape', keyCode: 229 });
    expect(screen.getByRole('dialog')).toBe(dialog);
    fireEvent.keyDown(composer, { key: 'Escape' });
    expect(panel?.hasAttribute('inert')).toBe(true);
    expect(document.activeElement).toBe(trigger);
  });

  it('closes the mobile Agent dialog and focuses the corresponding editor after a tool jump', async () => {
    renderAtWidth(320);
    fireEvent.click(screen.getByTitle('Toggle Ask AI Panel'));
    const dialog = screen.getByRole('dialog', { name: 'Character agent' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open description' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Description editor')));
  });

  it('restores the selected mode button when switching between mobile panels', () => {
    renderAtWidth(1023);
    const trigger = screen.getByTitle('Toggle Ask AI Panel');
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Orion' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Orion', pressed: true }));

    fireEvent.click(screen.getByRole('button', { name: 'Agent' }));
    expect(screen.getByRole('dialog', { name: 'Character agent' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Agent', pressed: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Close AI chat' }));
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps Agent docked with its resizer at 1024 pixels', () => {
    renderAtWidth(1024);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('separator', { name: 'Resize AI chat panel' })).toBeTruthy();
  });
});
