// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useVaultIO } from '../../../src/components/vault/useVaultIO';
import { VaultModals } from '../../../src/components/vault/VaultModals';
import { buildSettingsBackup } from '../../../src/services/SettingsBackupService';
import { vaultRestoreService, type LoadedRestore, type RestoreResult } from '../../../src/services/VaultRestoreService';
import JSZip from 'jszip';
import Dexie from 'dexie';
import { Blob as NodeBlob } from 'node:buffer';
import { characterDb } from '../../../src/db/CharacterDatabase';
import * as downloads from '../../../src/utils/downloadBlob';
import { characterSettingsService } from '../../../src/services/CharacterSettingsService';
import { DEFAULT_CHARACTER_VAULT_SETTINGS, DEFAULT_SETTINGS, type CharacterVaultSettings } from '../../../src/db/characterTypes';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountRestoreVault(refreshCharacters = vi.fn(async () => {}), refreshLorebooks = vi.fn(async () => {})) {
  const idle = () => {};
  function Vault() {
    const io = useVaultIO({
      characterCount: 1, lorebookCount: 1, vaultTab: 'characters',
      refreshCharacters, refreshLorebooks, importLorebookFile: vi.fn(), checkBeforeExport: false,
    });
    return (
      <>
        <input type="file" aria-label="Import backup" onChange={io.handleImport} />
        <button onClick={io.handleBackupClick}>Backup vault</button>
        <VaultModals
          isCreating={false}
          newCharacterName=""
          onNewCharacterNameChange={idle}
          onCreateSubmit={idle}
          onCreateCancel={idle}
          deleteConfirm={null}
          onDeleteConfirm={idle}
          onDeleteCancel={idle}
          copyConfirm={null}
          onCopyConfirm={idle}
          onCopyCancel={idle}
          backupConfirmOpen={io.backupConfirmOpen}
          isExportingVault={io.isExportingVault}
          onBackupConfirm={io.handleExportVault}
          onBackupCancel={io.handleBackupCancel}
          includeBackupKeys={io.includeBackupKeys}
          onIncludeBackupKeysChange={io.setIncludeBackupKeys}
          restorePreview={io.restoreLoaded?.preview ?? null}
          isRestoring={io.isRestoring}
          restoreProgress={io.restoreProgress}
          restoreResult={io.restoreResult}
          onRestoreConfirm={io.confirmRestore}
          onRestoreRetry={io.retryRestoreMetadata}
          onRestoreCancel={io.cancelRestore}
          onRestoreDismiss={io.dismissRestoreResult}
        />
      </>
    );
  }
  render(<Vault />);
}

it('shows completed imports after a settings failure and retries settings without restoring the archive again', async () => {
  const settings = buildSettingsBackup({
    id: 'app-settings', ui: { theme: 'dark', editorFontSize: 26, sidebarWidth: 280 }, version: 1,
  }, false);
  const loaded: LoadedRestore = {
    zip: new JSZip(),
    preview: {
      mode: 'full', manifest: null, settings, settingsError: null,
      characterPaths: ['characters/Card.json'], lorebookPaths: ['lorebooks/Book.json'],
      skippedCount: 0, exportedAt: null, includeKeys: false,
    },
  };
  vi.spyOn(characterSettingsService, 'getSettings').mockResolvedValue({
    id: 'app-settings', version: 1, ui: { theme: 'dark', editorFontSize: 26, sidebarWidth: 280 },
  });
  const partial: RestoreResult = {
    charactersImported: 1, charactersFailed: 0, lorebooksImported: 1, lorebooksFailed: 0, settingsApplied: false,
    errors: [{ path: 'settings.json', stage: 'settings', error: 'Settings write failed' }],
    pendingMetadata: [{ path: 'settings.json', stage: 'settings', backup: settings }],
  };
  vi.spyOn(vaultRestoreService, 'loadPreview').mockResolvedValue(loaded);
  const restore = vi.spyOn(vaultRestoreService, 'restore').mockResolvedValue(partial);
  const apply = vi.spyOn(vaultRestoreService, 'applySettingsBackup').mockResolvedValue(undefined);
  const refreshCharacters = vi.fn(async () => {});
  const refreshLorebooks = vi.fn(async () => {});
  mountRestoreVault(refreshCharacters, refreshLorebooks);
  const file = new File([], 'backup.zip');
  await act(async () => fireEvent.change(screen.getByLabelText('Import backup'), { target: { files: [file] } }));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Restore' })));
  expect(screen.getByText('Imported 1 card, 1 lorebook')).toBeTruthy();
  expect(screen.getByText(/Settings write failed/)).toBeTruthy();
  expect(refreshCharacters).toHaveBeenCalledOnce();
  expect(refreshLorebooks).toHaveBeenCalledOnce();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry remaining changes' })));
  expect(screen.getByText('Settings applied.')).toBeTruthy();
  expect(screen.queryByText(/Settings write failed/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry remaining changes' })).toBeNull();
  expect(restore).toHaveBeenCalledOnce();
  expect(apply).toHaveBeenCalledExactlyOnceWith(settings);
});


it.each([false, true])('restores the ZIP settings generation shown in preview (competing: %s)', async competing => {
  let stored: CharacterVaultSettings = {
    ...DEFAULT_CHARACTER_VAULT_SETTINGS,
    id: 'app-settings',
    ui: { ...DEFAULT_CHARACTER_VAULT_SETTINGS.ui,
      spellcheck: { enabled: true, language: 'en', ignoredWords: ['retained'], customWords: ['original'] },
    },
  };
  const read = vi.spyOn(characterSettingsService, 'getSettings').mockImplementation(async () => structuredClone(stored));
  vi.spyOn(characterSettingsService, 'runSettingsTransaction').mockImplementation(operation => operation());
  const write = vi.spyOn(characterSettingsService, 'saveSettings').mockImplementation(async settings => {
    stored = structuredClone(settings);
  });
  const backup = buildSettingsBackup({ ...stored, ui: { ...stored.ui, editorFontSize: 25 } }, false);
  delete backup.settings.ui.spellcheck.ignoredWords;
  backup.settings.ui.spellcheck.customWords = [];
  const zip = new JSZip();
  zip.file('settings.json', JSON.stringify(backup));
  const bytes = (await zip.generateAsync({ type: 'uint8array' })).slice().buffer as ArrayBuffer;
  const file = new File([bytes], 'settings.zip');
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes });

  mountRestoreVault();
  await act(async () => fireEvent.change(screen.getByLabelText('Import backup'), { target: { files: [file] } }));
  const confirm = await screen.findByRole('button', { name: 'Restore' });
  expect(read).toHaveBeenCalled();
  if (competing) stored = {
    ...stored, aiResetRevision: 1, settingsRestoreRevision: 1, ui: { ...stored.ui, editorFontSize: 31 },
  };
  await act(async () => fireEvent.click(confirm));
  if (competing) {
    expect(await screen.findByText(/Settings changed. Choose the backup again/)).toBeTruthy();
    expect(write).not.toHaveBeenCalled();
    expect(stored.ui.editorFontSize).toBe(31);
  } else {
    expect(await screen.findByText('Settings applied.')).toBeTruthy();
    expect(write).toHaveBeenCalledOnce();
    expect(stored.ui).toMatchObject({ editorFontSize: 25, spellcheck: { ignoredWords: ['retained'], customWords: [] } });
  }
});

it.each(['defaults', 'configured', 'legacy omission'] as const)('restores ZIP routing settings into a %s destination', async state => {
  let stored: CharacterVaultSettings = {
    ...DEFAULT_CHARACTER_VAULT_SETTINGS, id: 'app-settings',
    ai: { ...DEFAULT_SETTINGS.ai, baseUrl: 'https://openrouter.ai/api/v1' },
  };
  vi.spyOn(characterSettingsService, 'getSettings').mockImplementation(async () => structuredClone(stored));
  vi.spyOn(characterSettingsService, 'runSettingsTransaction').mockImplementation(operation => operation());
  vi.spyOn(characterSettingsService, 'saveSettings').mockImplementation(async row => { stored = structuredClone(row); });
  const backup = buildSettingsBackup(stored, false);
  if (state === 'legacy omission') {
    delete backup.clearedRouting;
    delete backup.settings.ai.endpointModesByBaseUrl;
  }
  const zip = new JSZip();
  zip.file('settings.json', JSON.stringify(backup));
  const bytes = (await zip.generateAsync({ type: 'uint8array' })).slice().buffer as ArrayBuffer;
  const file = new File([bytes], 'settings.zip');
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes });
  mountRestoreVault();
  await act(async () => fireEvent.change(screen.getByLabelText('Import backup'), { target: { files: [file] } }));
  const confirm = await screen.findByRole('button', { name: 'Restore' });
  if (state !== 'defaults') stored = { ...stored, ai: {
    ...stored.ai!, openRouter: { sort: 'price', minQuantization: 'fp8' },
    selectedProvider: 'configured-provider', endpointModesByBaseUrl: { 'https://custom.example/v1': 'anthropic' },
  } };
  await act(async () => fireEvent.click(confirm));
  expect(await screen.findByText('Settings applied.')).toBeTruthy();
  const legacy = state === 'legacy omission';
  expect(stored.ai?.openRouter?.sort).toBe(legacy ? 'price' : undefined);
  expect(stored.ai?.openRouter?.minQuantization).toBe(legacy ? 'fp8' : undefined);
  expect(stored.ai?.selectedProvider).toBe(legacy ? 'configured-provider' : undefined);
  expect(stored.ai?.endpointModesByBaseUrl).toEqual(legacy ? { 'https://custom.example/v1': 'anthropic' } : {});
});

it.each(['older default locale', 'explicit Auto', 'legacy omission'] as const)(
  'downloads a full vault ZIP through Backup vault and restores UI language from %s', async scenario => {
    let stored: CharacterVaultSettings = {
      ...structuredClone(DEFAULT_CHARACTER_VAULT_SETTINGS), id: 'app-settings',
      ui: { ...DEFAULT_CHARACTER_VAULT_SETTINGS.ui, language: 'auto' },
    };
    if (scenario === 'older default locale') delete stored.ui.language;
    vi.spyOn(characterSettingsService, 'getSettings').mockImplementation(async () => structuredClone(stored));
    vi.spyOn(characterSettingsService, 'runSettingsTransaction').mockImplementation(operation => operation());
    vi.spyOn(characterSettingsService, 'saveSettings').mockImplementation(async row => { stored = structuredClone(row); });
    vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
      Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
    vi.spyOn(characterDb, 'getAllCharacterListItems').mockResolvedValue([]);
    vi.spyOn(characterDb, 'getAllLorebookListItems').mockResolvedValue([]);
    vi.spyOn(characterDb.characterLorebookAttachments, 'toArray').mockImplementation(() => Dexie.Promise.resolve([]));
    vi.spyOn(characterDb, 'iterateAllCharacters').mockImplementation(async function* () {});
    vi.spyOn(characterDb, 'iterateAllLorebooks').mockImplementation(async function* () {});
    vi.stubGlobal('Blob', NodeBlob);
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
    mountRestoreVault();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Backup vault' })));
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: 'Download ZIP' })));
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    const zip = await JSZip.loadAsync(await download.mock.lastCall![0].arrayBuffer(), { checkCRC32: true });
    const payload = JSON.parse(await zip.file('settings.json')!.async('string'));
    if (scenario === 'legacy omission') {
      delete payload.settings.ui.language;
      zip.file('settings.json', JSON.stringify(payload));
    }
    const bytes = (await zip.generateAsync({ type: 'uint8array' })).slice().buffer as ArrayBuffer;
    const file = new File([bytes], 'settings.zip');
    Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes });
    stored = { ...stored, ui: { ...stored.ui, language: 'ko' } };
    await act(async () => fireEvent.change(screen.getByLabelText('Import backup'), { target: { files: [file] } }));
    const restore = await screen.findByRole('button', { name: 'Restore' }, { timeout: 5000 });
    await act(async () => fireEvent.click(restore));
    expect(await screen.findByText('Settings applied.')).toBeTruthy();
    expect(stored.ui.language).toBe(scenario === 'legacy omission' ? 'ko' : 'auto');
  },
);
