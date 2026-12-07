// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import { File as LocalFile } from 'node:buffer';
import Dexie from 'dexie';
import { CharacterSettingsPanel } from '../../../src/components/settings/CharacterSettingsPanel';
import { buildSettingsBackup } from '../../../src/services/SettingsBackupService';
import { DEFAULT_CHARACTER_VAULT_SETTINGS, DEFAULT_SETTINGS, type CharacterVaultSettings } from '../../../src/db/characterTypes';
import { characterDb } from '../../../src/db/CharacterDatabase';
import { characterSettingsService } from '../../../src/services/CharacterSettingsService';
import { getFavoriteTags, setFavoriteTags, STUDIO_FAVORITES_CHANGED_EVENT } from '../../../src/pages/ai-creation-studio/tags/tagData';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([false, true].flatMap(keys => [false, true].map(fail => [keys, fail] as const)))(
  'restores Studio favorite tags through Settings Backup (keys %s, write rejected %s)',
  async (keys, fail) => {
    const initial = { category: 'mood', tag: 'calm' };
    const imported = { category: 'mood', tag: 'bright' };
    setFavoriteTags([initial]);
    let destination: CharacterVaultSettings = {
      ...structuredClone(DEFAULT_CHARACTER_VAULT_SETTINGS), id: 'app-settings',
      ai: { ...DEFAULT_SETTINGS.ai, baseUrl: 'https://catalog.example/v1', apiKey: 'device', modelId: 'saved-model' },
    };
    vi.spyOn(characterDb, 'getSettings').mockImplementation(async () => structuredClone(destination));
    vi.spyOn(characterSettingsService, 'runSettingsTransaction').mockImplementation(operation => operation());
    vi.spyOn(characterSettingsService, 'watchAISettings').mockReturnValue(() => {});
    vi.spyOn(characterDb.settings, 'put').mockImplementation(row => {
      destination = structuredClone(row);
      return Dexie.Promise.resolve(destination.id);
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [] })));
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const backup = buildSettingsBackup({
      ...destination, ai: { ...destination.ai!, apiKey: 'archived' }, ui: { ...destination.ui, editorFontSize: 27 },
    }, keys, [imported]);
    const file = new LocalFile([JSON.stringify(backup)], 'settings.json', { type: 'application/json' });
    let reject = fail;
    const setItem = Storage.prototype.setItem;
    const notification = vi.fn();
    window.addEventListener(STUDIO_FAVORITES_CHANGED_EVENT, notification);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'cv-studio-favorite-tags' && reject) {
        reject = false;
        throw new DOMException('Favorite tags not saved', 'QuotaExceededError');
      }
      return setItem.call(this, key, value);
    });
    try {
      render(<CharacterSettingsPanel isOpen onClose={() => {}} reloadSettings={async () => {}} />);
      const tab = await screen.findByRole('tab', { name: 'Backup' });
      await act(async () => fireEvent.click(tab));
      const chooser = await screen.findByLabelText('Choose a settings backup file');
      await act(async () => fireEvent.change(chooser, { target: { files: [file] } }));
      const restore = await screen.findByRole('button', { name: 'Restore' });
      await act(async () => fireEvent.click(restore));

      if (fail) {
        const retry = await screen.findByRole('button', { name: 'Retry save' }, { timeout: 4000 });
        expect(screen.getByRole('status').textContent).toMatch(/not saved/i);
        expect(getFavoriteTags()).toEqual([initial]);
        expect(notification).not.toHaveBeenCalled();
        expect(destination.ui.editorFontSize).toBe(27);
        await act(async () => fireEvent.click(retry));
      }
      await waitFor(() => expect(screen.getByRole('status').textContent?.trim()).toBe('Saved'));
      expect(getFavoriteTags()).toEqual([imported]);
      expect(notification).toHaveBeenCalledOnce();
      expect(destination.ui.editorFontSize).toBe(27);
      expect(destination.ai?.apiKey).toBe(keys ? 'archived' : 'device');
    } finally {
      window.removeEventListener(STUDIO_FAVORITES_CHANGED_EVENT, notification);
    }
  },
);
