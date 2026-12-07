// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import Dexie from 'dexie';
import JSZip from 'jszip';
import { readFileSync } from 'node:fs';
import { createDefaultDraft } from '../../src/components/settings/hooks/useSettingsDraft';
import {
  DEFAULT_AGENT_SKILLS,
  DEFAULT_CHARACTER_VAULT_SETTINGS,
  DEFAULT_SETTINGS,
  type CharacterVaultSettings,
} from '../../src/db/characterTypes';
import { characterSettingsService } from '../../src/services/CharacterSettingsService';
import { characterDb } from '../../src/db/CharacterDatabase';
import { applyBackupToDraft, buildSettingsBackup, parseSettingsBackup } from '../../src/services/SettingsBackupService';
import { vaultRestoreService } from '../../src/services/VaultRestoreService';
import { getFavoriteTags, setFavoriteTags } from '../../src/pages/ai-creation-studio/tags/tagData';
import baseSettings from './fixtures/settings-three-defaults.json';

afterEach(() => {
  vi.restoreAllMocks();
});

function savedSettings(ui: Partial<CharacterVaultSettings['ui']> = {}): CharacterVaultSettings {
  return {
    id: 'app-settings',
    ui: { theme: 'dark', editorFontSize: 16, sidebarWidth: 280, ...ui },
    version: 1,
  };
}

function mockStorage(initial: CharacterVaultSettings = { ...DEFAULT_CHARACTER_VAULT_SETTINGS, id: 'app-settings' }) {
  let stored = structuredClone(initial);
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  vi.spyOn(characterSettingsService, 'getSettings').mockImplementation(async () => structuredClone(stored));
  return vi.spyOn(characterSettingsService, 'saveSettings').mockImplementation(async row => {
    stored = structuredClone(row);
  });
}

describe('vaultRestoreService.applySettingsBackup', () => {
  it.each([false, true])('retries only Studio favorite tags after their write fails (includes keys: %s)', async includeKeys => {
    const saveSettings = mockStorage();
    const previous = [{ category: 'mood', tag: 'Old' }];
    const restored = [{ category: 'mood', tag: 'New' }];
    setFavoriteTags(previous);
    const setItem = Storage.prototype.setItem;
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Storage is full', 'QuotaExceededError');
    });
    const settings = buildSettingsBackup(savedSettings({ editorFontSize: 26 }), includeKeys, restored);
    const result = await vaultRestoreService.restore({
      zip: new JSZip(),
      preview: {
        mode: 'full', manifest: null, settings, settingsError: null, characterPaths: [], lorebookPaths: [],
        skippedCount: 0, exportedAt: null, includeKeys,
      },
    });
    expect(result).toMatchObject({ settingsApplied: false, errors: [{ stage: 'studioFavorites', path: 'settings.json' }] });
    expect(getFavoriteTags()).toEqual(previous);
    expect(saveSettings).toHaveBeenCalledOnce();
    write.mockImplementation(setItem);
    expect(await vaultRestoreService.retryMetadata(result)).toMatchObject({ settingsApplied: true, errors: [] });
    expect(getFavoriteTags()).toEqual(restored);
    expect(saveSettings).toHaveBeenCalledOnce();
  });

  it.each([false, true])('applies the backed-up editor font size (includes keys: %s)', async includeKeys => {
    const saveSettings = mockStorage();
    await vaultRestoreService.applySettingsBackup(buildSettingsBackup(savedSettings({ editorFontSize: 26 }), includeKeys));
    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ ui: expect.objectContaining({ editorFontSize: 26 }) }),
    );
  });

  it('replaces the supplied spellcheck list and leaves an omitted legacy list alone', async () => {
    const saved = mockStorage(savedSettings({
      spellcheck: { enabled: true, language: 'en', ignoredWords: ['old'], customWords: ['retained'] },
    }));
    const backup = parseSettingsBackup({
      kind: 'charactervault-settings',
      version: 1,
      settings: { ui: { spellcheck: { ignoredWords: [] } } },
    });
    await vaultRestoreService.applySettingsBackup(backup);
    expect(saved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      ui: expect.objectContaining({
        spellcheck: { enabled: true, language: 'en', ignoredWords: [], customWords: ['retained'] },
      }),
    }));
  });

  it.each([{ agentSkills: undefined }, { agentSkills: [] }, { agentSkills: [...DEFAULT_AGENT_SKILLS] }])('restores the explicit or implicit skill preference', async ({ agentSkills }) => {
    const saveSettings = mockStorage({ ...savedSettings(), agentSkills: [] });
    const backup = buildSettingsBackup({ ...savedSettings(), agentSkills }, false);
    await vaultRestoreService.applySettingsBackup(JSON.parse(JSON.stringify(backup)));
    expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ agentSkills }));
  });

  it('preserves the device proxy URLs and tokens on vault restore', async () => {
    const ai = {
      ...DEFAULT_SETTINGS.ai,
      openCodeGoProxyUrl: 'https://device.example/opencode-go/v1',
      openCodeGoProxyToken: 'device-go-token',
      zaiCodingPlanProxyUrl: 'https://device.example/zai-coding/v1',
      zaiCodingPlanProxyToken: 'device-zai-token',
    };
    const saved = mockStorage({ ...savedSettings(), ai });
    const backup = buildSettingsBackup(savedSettings(), true);
    backup.settings.ai.openCodeGoProxyUrl = 'https://imported.example';
    backup.settings.ai.openCodeGoProxyToken = 'imported-token';
    await vaultRestoreService.applySettingsBackup(backup);
    expect(saved.mock.calls[0][0].ai).toMatchObject({
      openCodeGoProxyUrl: ai.openCodeGoProxyUrl,
      openCodeGoProxyToken: ai.openCodeGoProxyToken,
      zaiCodingPlanProxyUrl: ai.zaiCodingPlanProxyUrl,
      zaiCodingPlanProxyToken: ai.zaiCodingPlanProxyToken,
    });
  });

  it('restores agentKeepEdits when the backup had it on', async () => {
    const saveSettings = mockStorage();
    await vaultRestoreService.applySettingsBackup(
      buildSettingsBackup(savedSettings({ agentKeepEdits: true }), false),
    );
    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ ui: expect.objectContaining({ agentKeepEdits: true }) }),
    );
  });

  it('restores agentKeepEdits off when the backup predates it', async () => {
    const saveSettings = mockStorage();
    await vaultRestoreService.applySettingsBackup(buildSettingsBackup(savedSettings(), false));
    expect(saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ ui: expect.objectContaining({ agentKeepEdits: false }) }),
    );
  });
});

it('keeps an older unedited skill list implicit when imported from Settings', () => {
  expect(baseSettings.settings.agentSkills).toHaveLength(3);
  expect(baseSettings.settings).not.toHaveProperty('agentSkillsImplicit');
  const backup = parseSettingsBackup(baseSettings);
  const restored = applyBackupToDraft(createDefaultDraft(), backup);
  expect(restored.agentSkillsExplicit).toBe(false);
  expect(restored.agentSkills).toEqual(DEFAULT_AGENT_SKILLS);
});

it('keeps an older unedited skill list implicit when restoring a full ZIP', async () => {
  const store = mockStorage();
  const name = 'vault-lorebook-full.zip';
  const bytes = Uint8Array.from(readFileSync(`tests/services/fixtures/${name}`));
  const file = new File([bytes], name);
  Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer });
  vi.spyOn(characterDb, 'createLorebook').mockImplementation(async ({ name, book }) => ({
    id: 'lorebook', name, book: book!, tags: [], version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01',
  }));
  const loaded = await vaultRestoreService.loadPreview(file);
  expect(await vaultRestoreService.restore(loaded)).toMatchObject({ settingsApplied: true, lorebooksImported: 1, errors: [] });
  expect(store.mock.lastCall?.[0]).toHaveProperty('agentSkills', undefined);
});

it.each([
  ['empty', []],
  ['subset', baseSettings.settings.agentSkills.slice(0, 2)],
  ['edited', baseSettings.settings.agentSkills.map((skill, index) => index === 0 ? { ...skill, content: 'Edited' } : skill)],
  ['disabled', baseSettings.settings.agentSkills.map((skill, index) => index === 0 ? { ...skill, enabled: false } : skill)],
] as const)('preserves an older %s skill list as explicit', (_label, agentSkills) => {
  const backup = parseSettingsBackup({ ...baseSettings, settings: { ...baseSettings.settings, agentSkills } });
  const restored = applyBackupToDraft(createDefaultDraft(), backup);
  expect(restored.agentSkillsExplicit).toBe(true);
  expect(restored.agentSkills).toEqual(agentSkills);
});

it('marks a new backup of an explicitly stored historical default list', () => {
  const original = buildSettingsBackup({ ...savedSettings(), agentSkills: baseSettings.settings.agentSkills }, false);
  expect(original.settings.agentSkillsImplicit).toBe(false);
  const restored = applyBackupToDraft(createDefaultDraft(), parseSettingsBackup(JSON.parse(JSON.stringify(original))));
  expect(restored.agentSkillsExplicit).toBe(true);
  expect(restored.agentSkills).toEqual(baseSettings.settings.agentSkills);
});
