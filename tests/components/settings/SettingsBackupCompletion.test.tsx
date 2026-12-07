// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, it, expect, vi } from 'vitest';
import { File as LocalFile } from 'node:buffer';
import { AsyncLocalStorage } from 'node:async_hooks';
import Dexie from 'dexie';
import { CharacterSettingsPanel } from '../../../src/components/settings/CharacterSettingsPanel';
import { useSettingsDraft } from '../../../src/components/settings/hooks/useSettingsDraft';
import { buildSettingsBackup } from '../../../src/services/SettingsBackupService';
import { DEFAULT_CHARACTER_VAULT_SETTINGS, DEFAULT_SETTINGS, type CharacterVaultSettings } from '../../../src/db/characterTypes';
import { characterDb } from '../../../src/db/CharacterDatabase';
import { characterSettingsService } from '../../../src/services/CharacterSettingsService';
import { getFavoriteTags, setFavoriteTags } from '../../../src/pages/ai-creation-studio/tags/tagData';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});


function mockDestination(observeResets = false) {
  let destination: CharacterVaultSettings = {
    ...structuredClone(DEFAULT_CHARACTER_VAULT_SETTINGS), id: 'app-settings',
    ui: { ...DEFAULT_CHARACTER_VAULT_SETTINGS.ui, exportChecklist: true },
    ai: { ...DEFAULT_SETTINGS.ai, baseUrl: 'https://catalog.example/v1', apiKey: 'device', modelId: 'saved-model' },
  };
  vi.spyOn(characterDb, 'getSettings').mockImplementation(async () => structuredClone(destination));
  vi.spyOn(characterDb.settings, 'put').mockImplementation(row => {
    destination = structuredClone(row);
    return Dexie.Promise.resolve(destination.id);
  });
  const observers = new Set<Parameters<typeof characterSettingsService.watchAISettings>[0]>();
  const insideTransaction = new AsyncLocalStorage<boolean>();
  let transactions: Promise<unknown> = Promise.resolve();
  vi.spyOn(characterSettingsService, 'runSettingsTransaction').mockImplementation(operation => {
    if (insideTransaction.getStore()) return operation();
    const result = transactions.then(() => insideTransaction.run(true, operation));
    transactions = result.then(() => {
      if (observeResets) for (const observer of observers) {
        observer({
          ai: destination.ai ?? DEFAULT_SETTINGS.ai, revision: destination.aiResetRevision ?? 0,
          ...(destination.settingsRestoreRevision !== undefined
            && destination.settingsRestoreRevision === destination.aiResetRevision && { restored: destination }),
        });
      }
    }, () => {});
    return result;
  });
  vi.spyOn(characterSettingsService, 'watchAISettings').mockImplementation(observer => {
    observers.add(observer);
    return () => { observers.delete(observer); };
  });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [] })));
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  return () => destination;
}

it.each(['before Close', 'during Close', 'failed during Close'] as const)('keeps a visible preference through Close (%s)', async timing => {
  const read = mockDestination();
  const original = read().ui.exportChecklist;
  const put = vi.mocked(characterDb.settings.put).getMockImplementation()!;
  let rejectLateSave = timing === 'failed during Close';
  vi.mocked(characterDb.settings.put).mockImplementation((row, key) => {
    if (rejectLateSave && row.ui.exportChecklist === !original) {
      return Dexie.Promise.reject(new Error('Could not save the new export preference'));
    }
    return put(row, key);
  });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const reload = vi.fn(() => gate);
  const close = vi.fn();
  render(<CharacterSettingsPanel isOpen onClose={close} reloadSettings={reload} />);
  const workspace = await screen.findByRole('tab', { name: 'Character Workspace' });
  await act(async () => fireEvent.click(workspace));
  const first = await screen.findByRole('checkbox', { name: /^Review agent edits before applying/ });
  const last = screen.getByRole<HTMLInputElement>('checkbox', { name: /^Check cards before export/ });
  expect(last.checked).toBe(original);
  const closeControl = screen.getByRole('button', { name: 'Close settings panel' });
  await act(async () => fireEvent.click(first));
  if (timing === 'before Close') await act(async () => fireEvent.click(last));
  await act(async () => fireEvent.click(closeControl));
  await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  if (timing !== 'before Close') await act(async () => fireEvent.click(last));
  expect(last.checked).toBe(!original);
  await act(async () => finish());
  if (timing === 'failed during Close') {
    const retry = await screen.findByRole('button', { name: 'Retry save' });
    expect(close).not.toHaveBeenCalled();
    expect(last.checked).toBe(!original);
    rejectLateSave = false;
    await act(async () => fireEvent.click(retry));
    await waitFor(() => expect(read().ui.exportChecklist).toBe(!original));
    await act(async () => fireEvent.click(closeControl));
  }
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(read().ui.exportChecklist).toBe(!original);
});

it.each([false, true])('checks the restore notice and settings download (favorite-tags storage rejected: %s)', async reject => {
  const read = mockDestination();
  const oldTag = { category: 'mood', tag: 'calm' };
  const newTag = { category: 'mood', tag: 'bright' };
  setFavoriteTags([oldTag]);
  const backup = buildSettingsBackup({ ...read(), ui: { ...read().ui, editorFontSize: 27 } }, false, [newTag]);
  const file = new LocalFile([JSON.stringify(backup)], 'settings.json', { type: 'application/json' });
  const setItem = Storage.prototype.setItem;
  let tagsUnavailable = reject;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (tagsUnavailable && key === 'cv-studio-favorite-tags') throw new DOMException('Favorite tags not saved', 'QuotaExceededError');
    return setItem.call(this, key, value);
  });
  const { Blob: LocalBlob } = await import('node:buffer');
  vi.stubGlobal('Blob', LocalBlob);
  const downloads = await import('../../../src/utils/downloadBlob');
  const capture = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  render(<CharacterSettingsPanel isOpen onClose={() => {}} reloadSettings={async () => {}} />);
  const tab = await screen.findByRole('tab', { name: 'Backup' });
  await act(async () => fireEvent.click(tab));
  const fileInput = await screen.findByLabelText('Choose a settings backup file');
  await act(async () => fireEvent.change(fileInput, { target: { files: [file] } }));
  const confirm = await screen.findByRole('button', { name: 'Restore' });
  await act(async () => fireEvent.click(confirm));
  if (reject) await screen.findByRole('button', { name: 'Retry save' }, { timeout: 5000 });
  else await waitFor(() => expect(screen.getByRole('status').textContent?.trim()).toBe('Saved'), { timeout: 5000 });
  const successMessage = Boolean(screen.queryByText(/^Restored settings from the backup of/));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Export settings' })));
  const payload = capture.mock.lastCall?.[0];
  const saved = payload && JSON.parse(await payload.text());
  if (reject) {
    expect(successMessage).toBe(false);
    expect(capture).not.toHaveBeenCalled();
    expect(getFavoriteTags()).toEqual([oldTag]);
    expect(screen.getByRole('status').textContent).toMatch(/not saved/i);
    tagsUnavailable = false;
    const retry = screen.getByRole('button', { name: 'Retry save' });
    await act(async () => fireEvent.click(retry));
    await screen.findByText(/^Restored settings from the backup of/);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Export settings' })));
    expect(capture).toHaveBeenCalledOnce();
    const recovered = JSON.parse(await capture.mock.lastCall![0].text());
    expect(recovered.settings.studioFavorites).toEqual([newTag]);
    expect(recovered.settings.ui.editorFontSize).toBe(27);
  } else {
    expect(successMessage).toBe(true);
    expect(capture).toHaveBeenCalledOnce();
    expect(saved.settings.studioFavorites).toEqual([newTag]);
  }
});

it.each([
  { reject: false, originalWords: { customWords: ['originalword'], ignoredWords: ['originalignore'] } },
  { reject: true, originalWords: { customWords: ['originalword'], ignoredWords: ['originalignore'] } },
  { reject: false, originalWords: { customWords: [], ignoredWords: [] } },
])('restores prior settings after a second restore (%j)', async ({ reject, originalWords }) => {
  const read = mockDestination();
  await characterDb.settings.put({
    ...read(),
    ui: { ...read().ui, spellcheck: { ...read().ui.spellcheck!, ...originalWords } },
  });
  const oldTag = { category: 'mood', tag: 'calm' };
  const newTag = { category: 'mood', tag: 'bright' };
  setFavoriteTags([oldTag]);
  const oldFont = read().ui.editorFontSize;
  const setItem = Storage.prototype.setItem;
  let tagsUnavailable = reject;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (tagsUnavailable && key === 'cv-studio-favorite-tags') throw new DOMException('Favorite tags not saved', 'QuotaExceededError');
    return setItem.call(this, key, value);
  });
  const { Blob: LocalBlob } = await import('node:buffer');
  vi.stubGlobal('Blob', LocalBlob);
  const downloads = await import('../../../src/utils/downloadBlob');
  const capture = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  const close = vi.fn();
  render(<CharacterSettingsPanel isOpen onClose={close} reloadSettings={async () => {}} />);
  const tab = await screen.findByRole('tab', { name: 'Backup' });
  await act(async () => fireEvent.click(tab));
  const input = await screen.findByLabelText('Choose a settings backup file');
  const exportSettings = async () => {
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Export settings' })));
    return JSON.parse(await capture.mock.lastCall![0].text());
  };
  const prior = await exportSettings();
  const replacementWords = { customWords: ['replacementword'], ignoredWords: ['replacementignore'] };
  const replaced = {
    ...prior,
    exportedAt: '2026-01-02T00:00:00Z',
    settings: {
      ...prior.settings,
      ui: {
        ...prior.settings.ui, editorFontSize: 27, exportChecklist: false,
        spellcheck: { ...prior.settings.ui.spellcheck, ...replacementWords },
      },
      studioFavorites: [newTag],
    },
  };
  const restore = async (object: unknown) => {
    const file = new LocalFile([JSON.stringify(object)], 'settings.json', { type: 'application/json' });
    await act(async () => fireEvent.change(input, { target: { files: [file] } }));
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Restore' })));
  };
  await restore(replaced);
  if (reject) await screen.findByRole('button', { name: 'Retry save' }, { timeout: 5000 });
  else await screen.findByText(/^Restored settings from the backup of/, {}, { timeout: 5000 });
  expect(read().ui.editorFontSize).toBe(27);
  expect(read().ui.exportChecklist).toBe(false);
  expect(read().ui.spellcheck?.customWords).toContain(replacementWords.customWords[0]);
  expect(read().ui.spellcheck?.ignoredWords).toContain(replacementWords.ignoredWords[0]);
  tagsUnavailable = false;
  await restore(prior);
  const exported = await exportSettings();
  const acknowledged = Boolean(screen.queryByText(/^Restored settings from the backup of/));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close settings panel' })));
  expect(acknowledged).toBe(true);
  expect(close).toHaveBeenCalledOnce();
  expect.soft(read().ui.editorFontSize).toBe(oldFont);
  expect.soft(exported.settings.ui.editorFontSize).toBe(oldFont);
  expect.soft(exported.settings.ui.exportChecklist).toBe(true);
  expect.soft(read().ui.spellcheck).toMatchObject(originalWords);
  expect.soft(exported.settings.ui.spellcheck).toMatchObject(originalWords);
  expect(exported.settings.studioFavorites).toEqual([oldTag]);
});

it.each([false, true])('resaves a preference reverted after a final-stage save (failure: %s)', async reject => {
  const read = mockDestination();
  const reload = vi.fn(async () => {});
  if (reject) reload.mockRejectedValueOnce(new Error('Simulated final-stage failure'));
  const close = vi.fn();
  render(<CharacterSettingsPanel isOpen onClose={close} reloadSettings={reload} />);
  await act(async () => fireEvent.click(await screen.findByRole('tab', { name: 'Character Workspace' })));
  const checklist = await screen.findByRole<HTMLInputElement>('checkbox', { name: /^Check cards before export/ });
  expect(checklist.checked).toBe(true);
  await act(async () => fireEvent.click(checklist));
  if (reject) await screen.findByRole('button', { name: 'Retry save' }, { timeout: 5000 });
  else await waitFor(() => expect(screen.getByRole('status').textContent?.trim()).toBe('Saved'), { timeout: 5000 });
  expect(read().ui.exportChecklist).toBe(false);
  await characterSettingsService.addCustomWord('independentword');
  await characterSettingsService.addIgnoredWord('independentignore');
  await act(async () => fireEvent.click(checklist));
  expect(checklist.checked).toBe(true);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close settings panel' })));
  expect(close).toHaveBeenCalledOnce();
  expect(read().ui.exportChecklist).toBe(true);
  expect(read().ui.spellcheck).toMatchObject({
    ignoredWords: ['independentignore'],
    customWords: ['independentword'],
  });
});

it.each((['omitted', 'empty', 'malformed'] as const).flatMap(shape =>
  [false, true].map(competing => ({ shape, competing }))))('restores $shape dictionary lists (competing: $competing)', async ({ shape, competing }) => {
  const read = mockDestination();
  await characterSettingsService.addCustomWord('keptword');
  await characterSettingsService.addIgnoredWord('keptignore');
  const backup = buildSettingsBackup(read(), false);
  const spell = backup.settings.ui.spellcheck;
  if (shape === 'omitted') {
    delete spell.customWords;
    delete spell.ignoredWords;
  } else if (shape === 'empty') {
    spell.customWords = [];
    spell.ignoredWords = [];
  } else {
    Object.assign(spell, { customWords: [null, 4], ignoredWords: [{}] });
  }
  const file = new LocalFile([JSON.stringify(backup)], 'settings.json', { type: 'application/json' });
  render(<CharacterSettingsPanel isOpen onClose={() => {}} reloadSettings={async () => {}} />);
  await act(async () => fireEvent.click(await screen.findByRole('tab', { name: 'Backup' })));
  const input = screen.getByLabelText('Choose a settings backup file');
  await act(async () => fireEvent.change(input, { target: { files: [file] } }));
  if (shape === 'malformed') {
    expect.soft(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
    expect.soft(screen.queryAllByText(/invalid spellcheck/i).length).toBeGreaterThan(0);
  } else {
    const confirm = await screen.findByRole('button', { name: 'Restore' });
    if (competing) {
      await characterSettingsService.addCustomWord('newerword');
      await characterSettingsService.addIgnoredWord('newerignore');
    }
    await act(async () => fireEvent.click(confirm));
    await screen.findByText(/^Restored settings from the backup of/, {}, { timeout: 5000 });
  }
  expect(read().ui.spellcheck).toMatchObject({
    ignoredWords: shape === 'empty' ? [] : competing && shape === 'omitted' ? ['keptignore', 'newerignore'] : ['keptignore'],
    customWords: shape === 'empty' ? [] : competing && shape === 'omitted' ? ['keptword', 'newerword'] : ['keptword'],
  });
});

it.each([false, true])('waits for the older autosave and reports the confirmed clear result (clear rejects: %s)', async rejectClear => {
  const read = mockDestination();
  const baseUrl = 'https://opencode.ai/zen/go/v1';
  await characterDb.settings.put({
    ...read(),
    ai: {
      ...DEFAULT_SETTINGS.ai, baseUrl, apiKey: 'original-provider-key', modelId: 'minimax-m3',
      apiKeysByBaseUrl: { [baseUrl]: 'original-provider-key' },
      openCodeGoProxyUrl: 'https://worker.example/opencode-go/v1',
      openCodeGoProxyToken: 'original-proxy-token',
    },
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const saveAll = characterSettingsService.saveAllAISettings.bind(characterSettingsService);
  const olderSave = vi.spyOn(characterSettingsService, 'saveAllAISettings').mockImplementation(async (...args) => {
    await gate;
    return saveAll(...args);
  });
  const clear = vi.spyOn(characterSettingsService, 'clearAISettings');
  const put = vi.mocked(characterDb.settings.put).getMockImplementation()!;
  vi.mocked(characterDb.settings.put).mockImplementation((row, key) => {
    if (rejectClear && !row.ai?.openCodeGoProxyToken) {
      return Dexie.Promise.reject(new Error('Could not store cleared AI settings'));
    }
    return put(row, key);
  });

  const panel = () => <CharacterSettingsPanel isOpen onClose={() => {}} reloadSettings={async () => {}} />;
  const view = render(panel());
  const token = await screen.findByLabelText('Trusted proxy token');
  await act(async () => fireEvent.change(token, { target: { value: 'pending-proxy-token' } }));
  await waitFor(() => expect(olderSave).toHaveBeenCalledOnce(), { timeout: 5000 });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Clear AI Settings' })));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Yes, Clear Settings' })));
  expect.soft(clear).not.toHaveBeenCalled();
  expect.soft(screen.queryByText(/AI settings cleared/)).toBeNull();
  expect.soft(read().ai?.openCodeGoProxyToken).toBe('original-proxy-token');
  await act(async () => release());

  if (rejectClear) {
    await screen.findByText('Failed to clear AI settings');
    expect(screen.queryByText(/AI settings cleared/)).toBeNull();
    expect(read().ai?.openCodeGoProxyToken).toBe('pending-proxy-token');
  } else {
    await screen.findByText(/AI settings cleared/);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close settings panel' })));
    view.unmount();
    render(panel());
    await screen.findByRole('button', { name: 'Clear AI Settings' });
    expect(read().ai).toMatchObject({ apiKey: '', apiKeysByBaseUrl: {} });
    expect(read().ai?.openCodeGoProxyToken).toBeUndefined();
    expect(read().ai?.openCodeGoProxyUrl).toBeUndefined();
    expect(screen.queryByLabelText('Trusted proxy token')).toBeNull();
  }
});

it.each(['same panel', 'already open second panel', 'fresh panel after clearing'] as const)(
  'keeps cleared credentials absent after saving an unrelated preference from the %s', async actor => {
    const read = mockDestination(true);
    const baseUrl = 'https://opencode.ai/zen/go/v1';
    await characterDb.settings.put({
      ...read(),
      ai: {
        ...DEFAULT_SETTINGS.ai, baseUrl, apiKey: 'provider-key', modelId: 'minimax-m3',
        apiKeysByBaseUrl: { [baseUrl]: 'provider-key' },
        openCodeGoProxyUrl: 'https://worker.example/opencode-go/v1',
        openCodeGoProxyToken: 'proxy-token',
      },
    });
    const open = () => render(<CharacterSettingsPanel isOpen onClose={() => {}} reloadSettings={async () => {}} />);
    const current = await act(async () => open());
    const currentUI = within(current.container);
    await currentUI.findByLabelText('Trusted proxy token');
    const other = actor === 'already open second panel' ? await act(async () => open()) : null;
    if (other) await within(other.container).findByLabelText('Trusted proxy token');
    await act(async () => fireEvent.click(currentUI.getByRole('button', { name: 'Clear AI Settings' })));
    await act(async () => fireEvent.click(currentUI.getByRole('button', { name: 'Yes, Clear Settings' })));
    await currentUI.findByText('AI settings cleared. Your characters are safe.');
    expect(read().ai?.openCodeGoProxyToken).toBeUndefined();
    expect(read().ai?.apiKey).toBe('');
    const editor = actor === 'same panel' ? current : other ?? await act(async () => open());
    const ui = within(editor.container);
    await act(async () => fireEvent.click(await ui.findByRole('tab', { name: 'Character Workspace' })));
    const original = read().ui.exportChecklist;
    await act(async () => fireEvent.click(await ui.findByRole('checkbox', { name: /^Check cards before export/ })));
    await waitFor(() => expect(read().ui.exportChecklist).toBe(!original), { timeout: 6000 });
    expect.soft(read().ai?.openCodeGoProxyToken).toBeUndefined();
    expect.soft(read().ai?.apiKey).toBe('');
  },
);

it.each(['while exchanging', 'after exchange', 'without clearing', 'while restoring'] as const)(
  'handles the previously started NanoGPT sign-in when clearing %s', async timing => {
    const read = mockDestination();
    const baseUrl = 'https://nano-gpt.com/api/v1';
    await characterDb.settings.put({ ...read(), ai: { ...DEFAULT_SETTINGS.ai, baseUrl, apiKey: 'existing-key' } });
    const { webcrypto } = await import('node:crypto');
    vi.stubGlobal('crypto', webcrypto);
    const popup = vi.spyOn(window, 'open').mockReturnValue({ closed: false, close() {} } as unknown as Window);
    let complete!: (response: Response) => void;
    const exchange = vi.fn(() => new Promise<Response>(resolve => { complete = resolve; }));
    vi.stubGlobal('fetch', vi.fn(async (url: string, opts?: RequestInit) => {
      if (opts?.method === 'POST' && String(url).endsWith('/auth/keys')) return exchange();
      return Response.json({ data: [] });
    }));
    render(<CharacterSettingsPanel isOpen onClose={() => {}} reloadSettings={async () => {}} />);
    const signIn = await screen.findByRole('button', { name: 'Sign in with NanoGPT' });
    await act(async () => fireEvent.click(signIn));
    await waitFor(() => expect(popup).toHaveBeenCalledOnce());
    const state = new URL(String(popup.mock.calls[0][0])).searchParams.get('state');
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        data: { type: 'nanogpt-oauth-callback', code: 'returning-code', state },
      }));
    });
    expect(exchange).toHaveBeenCalledOnce();

    const finishExchange = async () => {
      await act(async () => complete(Response.json({ key: 'returned-key' })));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Signing in…' })).toBeNull());
    };
    const clear = async () => {
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Clear AI Settings' })));
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Yes, Clear Settings' })));
      await screen.findByText('AI settings cleared. Your characters are safe.');
      expect(read().ai?.apiKeysByBaseUrl?.[baseUrl]).toBeUndefined();
    };

    if (timing === 'while exchanging') await clear();
    if (timing === 'while restoring') {
      const backup = buildSettingsBackup({ ...read(), ai: { ...DEFAULT_SETTINGS.ai, baseUrl, apiKey: 'restored-key' } }, true);
      const restoring = openPanel();
      await act(async () => fireEvent.click(await restoring.ui.findByRole('tab', { name: 'Backup' })));
      const file = new LocalFile([JSON.stringify(backup)], 'settings.json', { type: 'application/json' });
      await act(async () => fireEvent.change(restoring.ui.getByLabelText('Choose a settings backup file'), { target: { files: [file] } }));
      await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Restore' })));
      await restoring.ui.findByText(/Restored settings from the backup of/);
    }
    await finishExchange();
    if (timing === 'while restoring') expect(read().ai?.apiKey).toBe('restored-key');
    else if (timing !== 'while exchanging') {
      await waitFor(() => expect(read().ai?.apiKeysByBaseUrl?.[baseUrl]).toBe('returned-key'), { timeout: 5000 });
    }
    if (timing === 'after exchange') await clear();
    if (timing === 'while exchanging') {
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close settings panel' })));
      expect(read().ai?.apiKeysByBaseUrl?.[baseUrl]).toBeUndefined();
      expect(screen.queryByText('Signed in. Choose a model!')).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Sign in with NanoGPT' })));
      await waitFor(() => expect(popup).toHaveBeenCalledTimes(2));
      const nextState = new URL(String(popup.mock.lastCall?.[0])).searchParams.get('state');
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: window.location.origin,
          data: { type: 'nanogpt-oauth-callback', code: 'late-old-code', state },
        }));
      });
      expect(exchange).toHaveBeenCalledOnce();
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', {
          origin: window.location.origin,
          data: { type: 'nanogpt-oauth-callback', code: 'new-code', state: nextState },
        }));
      });
      expect(exchange).toHaveBeenCalledTimes(2);
      await finishExchange();
      await waitFor(() => expect(read().ai?.apiKeysByBaseUrl?.[baseUrl]).toBe('returned-key'), { timeout: 5000 });
    }
  },
);

it('serializes Clear with an already-started save in a second panel', async () => {
  const read = mockDestination();
  const baseUrl = 'https://opencode.ai/zen/go/v1';
  await characterDb.settings.put({
    ...read(),
    ai: {
      ...DEFAULT_SETTINGS.ai, baseUrl, apiKey: 'provider-key', modelId: 'minimax-m3',
      openCodeGoProxyUrl: 'https://worker.example/opencode-go/v1', openCodeGoProxyToken: 'old-proxy-token',
    },
  });
  const renderPanel = () => render(<CharacterSettingsPanel isOpen onClose={() => {}} reloadSettings={async () => {}} />);
  const current = within(renderPanel().container);
  await current.findByLabelText('Trusted proxy token');
  const other = within(renderPanel().container);
  const token = await other.findByLabelText('Trusted proxy token');
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const saveAll = characterSettingsService.saveAllAISettings.bind(characterSettingsService);
  const held = vi.spyOn(characterSettingsService, 'saveAllAISettings').mockImplementationOnce(async (...args) => {
    await gate;
    return saveAll(...args);
  });
  await act(async () => fireEvent.change(token, { target: { value: 'older-write-token' } }));
  await waitFor(() => expect(held).toHaveBeenCalledOnce(), { timeout: 5000 });
  await act(async () => fireEvent.click(current.getByRole('button', { name: 'Clear AI Settings' })));
  await act(async () => fireEvent.click(current.getByRole('button', { name: 'Yes, Clear Settings' })));
  expect(current.queryByText(/AI settings cleared/)).toBeNull();
  await act(async () => finish());
  await current.findByText(/AI settings cleared/);
  expect(read().aiResetRevision).toBe(1);
  expect(read().ai?.openCodeGoProxyToken).toBeUndefined();
  expect(read().ai?.apiKey).toBe('');
});

it.each([false, true])('orders a confirmed restore and a second panel autosave (competing: %s)', async competing => {
  const read = mockDestination();
  const backup = buildSettingsBackup({ ...read(), ui: { ...read().ui, editorFontSize: 28, exportChecklist: true } }, false);
  const restoring = openPanel();
  const writing = openPanel();
  await act(async () => fireEvent.click(await restoring.ui.findByRole('tab', { name: 'Backup' })));
  await act(async () => fireEvent.click(await writing.ui.findByRole('tab', { name: 'Character Workspace' })));
  const input = await restoring.ui.findByLabelText('Choose a settings backup file');
  const file = new LocalFile([JSON.stringify(backup)], 'settings.json', { type: 'application/json' });
  await act(async () => fireEvent.change(input, { target: { files: [file] } }));
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const write = characterSettingsService.saveSettings.bind(characterSettingsService);
  const held = vi.spyOn(characterSettingsService, 'saveSettings').mockImplementationOnce(async settings => {
    await gate;
    await write(settings);
  });
  await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Restore' })));
  await waitFor(() => expect(held).toHaveBeenCalledOnce(), { timeout: 5000 });
  expect(restoring.ui.queryByText(/Restored settings from the backup of/)).toBeNull();
  if (competing) {
    await act(async () => fireEvent.click(writing.ui.getByRole('checkbox', { name: /^Check cards before export/ })));
    await act(async () => fireEvent.click(writing.ui.getByRole('button', { name: 'Close settings panel' })));
  }
  await act(async () => finish());
  await restoring.ui.findByText(/Restored settings from the backup of/);
  if (competing) await waitFor(() => expect(writing.ui.getByRole<HTMLInputElement>('checkbox', { name: /^Check cards before export/ }).checked).toBe(true));
  expect(read()).toMatchObject({ aiResetRevision: 1, settingsRestoreRevision: 1, ui: { editorFontSize: 28, exportChecklist: true } });
  expect(held).toHaveBeenCalledOnce();
});

it('refreshes credentials in a second open panel and accepts a token entered after Clear', async () => {
  const read = mockDestination(true);
  const baseUrl = 'https://opencode.ai/zen/go/v1';
  await characterDb.settings.put({
    ...read(),
    ai: {
      ...DEFAULT_SETTINGS.ai, baseUrl, apiKey: 'provider-key', modelId: 'minimax-m3',
      openCodeGoProxyUrl: 'https://worker.example/opencode-go/v1', openCodeGoProxyToken: 'old-proxy-token',
    },
  });
  const renderPanel = () => render(<CharacterSettingsPanel isOpen onClose={() => {}} reloadSettings={async () => {}} />);
  const current = within(renderPanel().container);
  await current.findByLabelText('Trusted proxy token');
  const other = within(renderPanel().container);
  await other.findByLabelText('Trusted proxy token');
  const original = read().ui.exportChecklist;
  await act(async () => fireEvent.click(other.getByRole('tab', { name: 'Character Workspace' })));
  await act(async () => fireEvent.click(other.getByRole('checkbox', { name: /^Check cards before export/ })));
  await act(async () => fireEvent.click(current.getByRole('button', { name: 'Clear AI Settings' })));
  await act(async () => fireEvent.click(current.getByRole('button', { name: 'Yes, Clear Settings' })));
  await current.findByText(/AI settings cleared/);
  await act(async () => fireEvent.click(other.getByRole('tab', { name: 'AI Config' })));
  await waitFor(() => expect(other.queryByLabelText('Trusted proxy token')).toBeNull());

  const selector = other.getByRole('option', { name: 'OpenCode Go' }).closest('select')!;
  await act(async () => fireEvent.change(selector, { target: { value: 'opencode-go' } }));
  const url = await other.findByLabelText(/^Trusted Go proxy URL/);
  await act(async () => fireEvent.change(url, { target: { value: 'https://new-worker.example/opencode-go/v1' } }));
  const token = other.getByLabelText('Trusted proxy token');
  await act(async () => fireEvent.change(token, { target: { value: 'deliberately-entered-token' } }));
  await waitFor(() => expect(read().ai?.openCodeGoProxyToken).toBe('deliberately-entered-token'), { timeout: 5000 });
  expect(read().ai?.apiKey).toBe('');
  expect(read().ui.exportChecklist).toBe(!original);
});

function openPanel() {
  const close = vi.fn();
  const ui = within(render(<CharacterSettingsPanel isOpen onClose={close} reloadSettings={async () => {}} />).container);
  const finish = async () => {
    await act(async () => fireEvent.click(ui.getByRole('button', { name: 'Close settings panel' })));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
  };
  return { ui, finish };
}

async function chooseProvider(ui: ReturnType<typeof within>, name: string, value: string) {
  const selector = (await ui.findByRole('option', { name, exact: true })).closest('select')!;
  await act(async () => fireEvent.change(selector, { target: { value } }));
}

it.each([
  ['OpenCode Go', 'opencode-go', 'https://opencode.ai/zen/go/v1', 'OpenRouter', 'openrouter', 'https://openrouter.ai/api/v1', false],
  ['OpenCode Go', 'opencode-go', 'https://opencode.ai/zen/go/v1', 'OpenRouter', 'openrouter', 'https://openrouter.ai/api/v1', true],
  ['OpenRouter', 'openrouter', 'https://openrouter.ai/api/v1', 'OpenCode Go', 'opencode-go', 'https://opencode.ai/zen/go/v1', true],
] as const)('binds a %s key (%s, %s) when switching to %s (%s, %s, earlier write: %s)', async (
  firstName, firstId, firstUrl, secondName, secondId, secondUrl, competing,
) => {
  const read = mockDestination(true);
  await characterDb.settings.put({ ...read(), ai: { ...DEFAULT_SETTINGS.ai } });
  const first = openPanel();
  const second = openPanel();
  const blank = await second.ui.findByPlaceholderText('Enter your API key') as HTMLInputElement;
  expect(blank.value).toBe('');
  if (competing) {
    await chooseProvider(first.ui, firstName, firstId);
    await act(async () => fireEvent.change(first.ui.getByPlaceholderText('Enter your API key'), { target: { value: 'first-fixture-key' } }));
    await first.finish();
    expect(read().ai?.apiKey).toBe('first-fixture-key');
  }
  await chooseProvider(second.ui, secondName, secondId);
  expect((second.ui.getByPlaceholderText('Enter your API key') as HTMLInputElement).value).toBe('');
  await second.finish();
  expect(read().ai?.baseUrl).toBe(secondUrl);
  expect(read().ai?.apiKey).toBe('');
  expect(read().ai?.apiKeysByBaseUrl?.[secondUrl]).toBeUndefined();
  expect(read().ai?.apiKeysByBaseUrl?.[firstUrl]).toBe(competing ? 'first-fixture-key' : undefined);
});

it.each([
  ['https://opencode.ai/zen/go/v1', /^Trusted Go proxy URL/, 'openCodeGoProxyUrl', 'openCodeGoProxyToken', 'opencode-go', false],
  ['https://opencode.ai/zen/go/v1', /^Trusted Go proxy URL/, 'openCodeGoProxyUrl', 'openCodeGoProxyToken', 'opencode-go', true],
  ['https://api.z.ai/api/coding/paas/v4', /^Trusted Z.ai Coding Plan proxy URL/, 'zaiCodingPlanProxyUrl', 'zaiCodingPlanProxyToken', 'zai-coding', false],
  ['https://api.z.ai/api/coding/paas/v4', /^Trusted Z.ai Coding Plan proxy URL/, 'zaiCodingPlanProxyUrl', 'zaiCodingPlanProxyToken', 'zai-coding', true],
] as const)('binds a saved proxy token to the URL where it was entered (%s, earlier write: %s)', async (baseUrl, label, urlField, tokenField, route, competing) => {
  const read = mockDestination(true);
  await characterDb.settings.put({ ...read(), ai: {
    ...DEFAULT_SETTINGS.ai,
    baseUrl,
    [urlField]: 'https://first.example/' + route + '/v1',
  } });
  const first = openPanel();
  const second = openPanel();
  const secondUrl = await second.ui.findByLabelText(label);
  expect((second.ui.getByLabelText('Trusted proxy token') as HTMLInputElement).value).toBe('');
  if (competing) {
    const token = await first.ui.findByLabelText('Trusted proxy token');
    await act(async () => fireEvent.change(token, { target: { value: 'fixture-proxy-token' } }));
    await first.finish();
    expect(read().ai?.[tokenField]).toBe('fixture-proxy-token');
  }
  const newUrl = 'https://second.example/' + route + '/v1';
  await act(async () => fireEvent.change(secondUrl, { target: { value: newUrl } }));
  expect((second.ui.getByLabelText('Trusted proxy token') as HTMLInputElement).value).toBe('');
  await second.finish();
  expect(read().ai?.[urlField]).toBe(newUrl);
  expect(read().ai?.[tokenField]).toBeUndefined();
});

it.each([false, true])('restores the confirmed preference when it already matches the open draft (earlier write: %s)', async competing => {
  const read = mockDestination(true);
  const backup = buildSettingsBackup(read(), false);
  const restoring = openPanel();
  await act(async () => fireEvent.click(await restoring.ui.findByRole('tab', { name: 'Backup' })));
  const input = await restoring.ui.findByLabelText('Choose a settings backup file');
  const file = new LocalFile([JSON.stringify(backup)], 'settings.json', { type: 'application/json' });
  await act(async () => fireEvent.change(input, { target: { files: [file] } }));
  const confirm = await screen.findByRole('button', { name: 'Restore' });
  if (competing) {
    const editing = openPanel();
    const tab = await editing.ui.findByRole('tab', { name: 'Character Workspace' });
    await act(async () => fireEvent.click(tab));
    const checkbox = await editing.ui.findByRole('checkbox', { name: /^Check cards before export/ });
    await act(async () => fireEvent.click(checkbox));
    await editing.finish();
    expect(read().ui.exportChecklist).toBe(false);
  }
  await act(async () => fireEvent.click(confirm));
  await restoring.ui.findByText(/Restored settings from the backup of/, {}, { timeout: 5000 });
  expect(read().ui.exportChecklist).toBe(true);
});

it.each(['set on a new URL', 'clear on the same URL', 'save an unrelated preference'] as const)(
  'keeps the proxy token bound to its URL when another panel chose to %s', async choice => {
    const read = mockDestination(true);
    const baseUrl = 'https://opencode.ai/zen/go/v1';
    const originalUrl = 'https://first.example/opencode-go/v1';
    await characterDb.settings.put({ ...read(), ai: {
      ...DEFAULT_SETTINGS.ai, baseUrl, openCodeGoProxyUrl: originalUrl, openCodeGoProxyToken: 'original-token',
    } });
    const first = openPanel();
    const second = openPanel();
    const secondToken = await second.ui.findByLabelText('Trusted proxy token');
    await act(async () => fireEvent.change(await first.ui.findByLabelText('Trusted proxy token'), { target: { value: 'newer-token' } }));
    await first.finish();

    const newUrl = 'https://second.example/opencode-go/v1';
    if (choice === 'set on a new URL') {
      await act(async () => fireEvent.change(second.ui.getByLabelText(/^Trusted Go proxy URL/), { target: { value: newUrl } }));
      await act(async () => fireEvent.change(secondToken, { target: { value: 'original-token' } }));
    } else if (choice === 'clear on the same URL') {
      await act(async () => fireEvent.change(secondToken, { target: { value: '' } }));
    } else {
      await act(async () => fireEvent.click(second.ui.getByRole('tab', { name: 'Character Workspace' })));
      await act(async () => fireEvent.click(second.ui.getByRole('checkbox', { name: /^Check cards before export/ })));
    }
    await second.finish();
    expect(read().ai?.openCodeGoProxyUrl).toBe(choice === 'set on a new URL' ? newUrl : originalUrl);
    expect(read().ai?.openCodeGoProxyToken).toBe(choice === 'set on a new URL' ? 'original-token'
      : choice === 'clear on the same URL' ? undefined : 'newer-token');
  },
);

it.each([false, true])('applies backup preferences while protecting current device credentials (cleared first: %s)', async cleared => {
  const read = mockDestination();
  const baseUrl = 'https://opencode.ai/zen/go/v1';
  await characterDb.settings.put({ ...read(), ai: {
    ...DEFAULT_SETTINGS.ai, baseUrl, apiKey: 'original-key', openCodeGoProxyUrl: 'https://first.example/opencode-go/v1',
    openCodeGoProxyToken: 'original-token',
  } });
  const backup = buildSettingsBackup({ ...read(), ui: { ...read().ui, exportChecklist: false } }, cleared);
  const restoring = openPanel();
  await act(async () => fireEvent.click(await restoring.ui.findByRole('tab', { name: 'Backup' })));
  const input = await restoring.ui.findByLabelText('Choose a settings backup file');
  const file = new LocalFile([JSON.stringify(backup)], 'settings.json', { type: 'application/json' });
  await act(async () => fireEvent.change(input, { target: { files: [file] } }));
  const confirm = await screen.findByRole('button', { name: 'Restore' });
  if (cleared) {
    await characterSettingsService.clearAISettings();
  } else {
    await characterSettingsService.saveAISettings({
      ...DEFAULT_SETTINGS.ai, baseUrl, apiKey: 'newer-key', openCodeGoProxyUrl: 'https://second.example/opencode-go/v1',
      openCodeGoProxyToken: 'newer-token',
    });
  }
  await act(async () => fireEvent.click(confirm));
  if (!cleared) await restoring.ui.findByText(/Restored settings from the backup of/);
  else await restoring.ui.findByText(/Settings changed. Choose the backup again/);
  expect(read().ui.exportChecklist).toBe(cleared);
  await restoring.finish();
  expect(read().ai?.apiKey).toBe(cleared ? '' : 'newer-key');
  expect(read().ai?.openCodeGoProxyToken).toBe(cleared ? undefined : 'newer-token');
});

it.each([false, true])('preserves an OpenRouter preference when a stale panel first creates the options group (competing: %s)', async competing => {
  const read = mockDestination(true);
  await characterDb.settings.put({ ...read(), ai: { ...DEFAULT_SETTINGS.ai, baseUrl: 'https://openrouter.ai/api/v1' } });
  expect(read().ai?.openRouter).toBeUndefined();
  const first = openPanel();
  const second = openPanel();
  const noTraining = await first.ui.findByRole('checkbox', { name: /^No training on prompts/ });
  const free = await second.ui.findByRole('checkbox', { name: /^Free models only/ });
  if (competing) {
    await act(async () => fireEvent.click(noTraining));
    await first.finish();
    expect(read().ai?.openRouter?.denyDataCollection).toBe(true);
  }
  await act(async () => fireEvent.click(free));
  await second.finish();
  expect(read().ai?.openRouter?.freeModelsOnly).toBe(true);
  expect(read().ai?.openRouter?.denyDataCollection).toBe(competing ? true : undefined);
});

it.each(['missing', 'existing', 'explicit clear'] as const)('merges OpenRouter routing across two mounted drafts (%s)', async state => {
  const read = mockDestination(true);
  const baseUrl = 'https://openrouter.ai/api/v1';
  const storedPins = state === 'missing' ? undefined : { previous: 'provider-zero' };
  await characterDb.settings.put({ ...read(), ai: { ...DEFAULT_SETTINGS.ai, baseUrl,
    ...(storedPins && { openRouter: { providerByModelId: storedPins } }),
  } });
  const mountDraft = () => {
    const options = { isOpen: true, reloadSettings: async () => {}, addToast: vi.fn(), panelRef: createRef<HTMLElement>() };
    return renderHook(() => useSettingsDraft(options));
  };
  const first = mountDraft();
  const second = mountDraft();
  await waitFor(() => {
    expect(first.result.current.draft.ai.baseUrl).toBe(baseUrl);
    expect(second.result.current.draft.ai.baseUrl).toBe(baseUrl);
  });
  const addPin = (panel: typeof first, model: string, pin: string) => panel.result.current.setDraft(draft => ({
    ...draft, ai: { ...draft.ai, openRouter: {
      ...draft.ai.openRouter, providerByModelId: { ...draft.ai.openRouter?.providerByModelId, [model]: pin },
    } },
  }));
  act(() => addPin(first, 'first', 'provider-one'));
  await act(async () => { expect(await first.result.current.flush()).toBe(true); });
  if (state === 'explicit clear') {
    act(() => second.result.current.setDraft(draft => ({ ...draft, ai: { ...draft.ai, openRouter: undefined } })));
  } else act(() => addPin(second, 'second', 'provider-two'));
  await act(async () => { expect(await second.result.current.flush()).toBe(true); });
  expect(read().ai?.openRouter?.providerByModelId).toEqual(state === 'explicit clear' ? undefined : {
    ...storedPins, first: 'provider-one', second: 'provider-two',
  });
});

it.each(['unchanged', 'newer key', 'newer removal', 'manual change', 'manual removal'] as const)(
  'does not resave an acknowledged NanoGPT key over a later key decision (%s)', async outcome => {
  const read = mockDestination(true);
  const baseUrl = 'https://nano-gpt.com/api/v1';
  const otherUrl = 'https://other.example/v1';
  await characterDb.settings.put({ ...read(), ai: { ...DEFAULT_SETTINGS.ai, baseUrl, apiKey: 'initial-key' } });
  const { webcrypto } = await import('node:crypto');
  vi.stubGlobal('crypto', webcrypto);
  const popup = vi.spyOn(window, 'open').mockReturnValue({ closed: false, close() {} } as unknown as Window);
  const afterStored = vi.fn();
  const put = vi.mocked(characterDb.settings.put).getMockImplementation()!;
  vi.mocked(characterDb.settings.put).mockImplementation((row, key) => {
    const firstWrite = row.ai?.apiKey === 'returned-key' && !afterStored.mock.calls.length;
    const result = put(row, key);
    if (firstWrite) afterStored();
    return result;
  });
  vi.stubGlobal('fetch', vi.fn(async (_url: string, opts?: RequestInit) =>
    opts?.method === 'POST' ? Response.json({ key: 'returned-key' }) : Response.json({ data: [] })));
  const signingIn = openPanel();
  const signIn = await signingIn.ui.findByRole('button', { name: 'Sign in with NanoGPT' });
  const streaming = signingIn.ui.getByRole('checkbox', { name: 'Enable streaming' });
  await act(async () => fireEvent.click(streaming));
  expect(read().ai?.enableStreaming).toBe(true);
  await act(async () => fireEvent.click(signIn));
  await waitFor(() => expect(popup).toHaveBeenCalledOnce());
  const state = new URL(String(popup.mock.calls[0][0])).searchParams.get('state');
  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      data: { type: 'nanogpt-oauth-callback', code: 'fixture-code', state },
    }));
  });
  await waitFor(() => expect(afterStored).toHaveBeenCalledOnce());
  await waitFor(() => expect(signingIn.ui.getByPlaceholderText<HTMLInputElement>('Enter your API key').value).toBe('returned-key'));
  if (outcome !== 'unchanged') {
    const key = outcome === 'newer removal' ? '' : 'newly-saved-key';
    await characterSettingsService.saveAISettings({
      ...read().ai!, apiKey: key, apiKeysByBaseUrl: { [otherUrl]: 'other-key', ...(key && { [baseUrl]: key }) },
    });
  }
  if (outcome.startsWith('manual')) await act(async () => fireEvent.change(
    signingIn.ui.getByPlaceholderText('Enter your API key'), { target: { value: outcome === 'manual change' ? 'manual-key' : '' } },
  ));
  await signingIn.finish();
  const expected = { unchanged: 'returned-key', 'newer key': 'newly-saved-key', 'newer removal': '',
    'manual change': 'manual-key', 'manual removal': '' }[outcome];
  expect(read().ai?.apiKey).toBe(expected);
  expect(read().ai?.apiKeysByBaseUrl?.[baseUrl]).toBe(expected || undefined);
  expect(read().ai?.apiKeysByBaseUrl?.[otherUrl]).toBe(outcome === 'unchanged' ? undefined : 'other-key');
  expect(read().ai?.enableStreaming).toBe(false);
});

it.each(['defaults', 'configured', 'legacy omission'] as const)('restores JSON routing settings into a %s destination', async state => {
  const read = mockDestination(true);
  const baseUrl = 'https://openrouter.ai/api/v1';
  await characterDb.settings.put({ ...read(), ai: { ...DEFAULT_SETTINGS.ai, baseUrl } });
  const backup = buildSettingsBackup(read(), false);
  if (state === 'legacy omission') {
    delete backup.clearedRouting;
    delete backup.settings.ai.endpointModesByBaseUrl;
  }
  const file = new LocalFile([JSON.stringify(backup)], 'settings.json', { type: 'application/json' });
  if (state !== 'defaults') {
    await characterSettingsService.saveAISettings({ ...read().ai!, openRouter: { sort: 'price', minQuantization: 'fp8' },
      selectedProvider: 'configured-provider', endpointModesByBaseUrl: { 'https://custom.example/v1': 'anthropic' },
    });
    expect(read().ai?.openRouter?.sort).toBe('price');
  }
  const panel = openPanel();
  await act(async () => fireEvent.click(await panel.ui.findByRole('tab', { name: 'Backup' })));
  await act(async () => fireEvent.change(panel.ui.getByLabelText('Choose a settings backup file'), { target: { files: [file] } }));
  await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Restore' })));
  await panel.ui.findByText(/Restored settings from the backup of/);
  const legacy = state === 'legacy omission';
  expect(read().ai?.openRouter?.sort).toBe(legacy ? 'price' : undefined);
  expect(read().ai?.openRouter?.minQuantization).toBe(legacy ? 'fp8' : undefined);
  expect(read().ai?.selectedProvider).toBe(legacy ? 'configured-provider' : undefined);
  expect(read().ai?.endpointModesByBaseUrl).toEqual(legacy ? { 'https://custom.example/v1': 'anthropic' } : {});
});

it.each(['older default locale', 'explicit Auto', 'legacy omission'] as const)(
  'exports settings JSON from the mounted panel and restores UI language from %s', async scenario => {
    const read = mockDestination(true);
    const baseUrl = 'https://openrouter.ai/api/v1';
    const previous = read();
    const source: CharacterVaultSettings = { ...previous, ai: { ...DEFAULT_SETTINGS.ai, baseUrl }, ui: { ...previous.ui, language: 'auto' as const } };
    if (scenario === 'older default locale') delete source.ui.language;
    await characterDb.settings.put(source);
    const { Blob: LocalBlob } = await import('node:buffer');
    vi.stubGlobal('Blob', LocalBlob);
    const downloads = await import('../../../src/utils/downloadBlob');
    const capture = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
    const origin = openPanel();
    await act(async () => fireEvent.click(await origin.ui.findByRole('tab', { name: 'Backup' })));
    await act(async () => fireEvent.click(origin.ui.getByRole('button', { name: 'Export settings' })));
    await waitFor(() => expect(capture).toHaveBeenCalledOnce());
    const payload = JSON.parse(await capture.mock.lastCall![0].text());
    cleanup();
    if (scenario === 'legacy omission') delete payload.settings.ui.language;
    await characterDb.settings.put({ ...read(), ui: { ...read().ui, language: 'ko' } });
    const panel = openPanel();
    await act(async () => fireEvent.click(await panel.ui.findByRole('tab', { name: 'Backup' })));
    const file = new LocalFile([JSON.stringify(payload)], 'settings.json', { type: 'application/json' });
    await act(async () => fireEvent.change(panel.ui.getByLabelText('Choose a settings backup file'), { target: { files: [file] } }));
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Restore' })));
    await panel.ui.findByText(/Restored settings from the backup of/);
    expect(read().ui.language).toBe(scenario === 'legacy omission' ? 'ko' : 'auto');
  },
);
