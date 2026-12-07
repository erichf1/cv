import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SKILLS } from '../../src/db/characterTypes';
import {
  activeAgentSkills,
  cloneDefaultAgentSkills,
  isEditedDefaultSkill,
  normalizeAgentSkills,
  resolveAgentSkills,
  storableAgentSkills,
  validateAgentSkills,
} from '../../src/services/agentSkills';
import {
  applyBackupToDraft,
  buildSettingsBackup,
  parseSettingsBackup,
} from '../../src/services/SettingsBackupService';
import { createDefaultDraft } from '../../src/components/settings/hooks/useSettingsDraft';

describe('agent skills settings', () => {
  it('uses the defaults until the list is stored', () => {
    expect(resolveAgentSkills(undefined)).toEqual(DEFAULT_AGENT_SKILLS);
    expect(resolveAgentSkills([])).toEqual([]);
  });

  it('every default skill is usable and uniquely named', () => {
    expect(validateAgentSkills(DEFAULT_AGENT_SKILLS)).toBeNull();
    for (const skill of DEFAULT_AGENT_SKILLS) {
      expect(skill.name.trim()).not.toBe('');
      expect(skill.description.trim()).not.toBe('');
      expect(skill.content.trim()).not.toBe('');
    }
  });

  it('adds the five built-ins to profiles with no list and preserves explicit pre-upgrade lists', () => {
    const previousDefaults = DEFAULT_AGENT_SKILLS.slice(0, 3);
    const edited = [{ ...previousDefaults[0], content: 'Custom instructions.', enabled: false }, previousDefaults[2]];

    expect(resolveAgentSkills(undefined).slice(3).map(({ id, name }) => [id, name])).toEqual([
      ['default-card-blueprint', 'Card Blueprint'],
      ['default-dialogue-examples', 'Dialogue Examples'],
      ['default-card-playtest', 'Card Playtest'],
      ['default-lorebook-consolidation', 'Lorebook Consolidation'],
      ['default-portrait-prompt', 'Portrait Prompt'],
    ]);
    for (const saved of [previousDefaults, edited, []]) {
      expect(resolveAgentSkills(saved)).toEqual(saved);
      expect(storableAgentSkills(saved)).toEqual(saved);
    }
  });

  it('rejects duplicate names and nameless skills with content', () => {
    const base = { description: '', content: 'x' };
    expect(
      validateAgentSkills([
        { id: '1', name: 'Tone', ...base },
        { id: '2', name: ' tone ', ...base },
      ]),
    ).toContain('two skills are named');
    expect(validateAgentSkills([{ id: '1', name: '', ...base }])).toContain('needs a name');
    expect(validateAgentSkills([{ id: '1', name: '', description: '', content: '' }])).toBeNull();
  });

  it('normalizes stored values', () => {
    expect(normalizeAgentSkills('nope')).toBeUndefined();
    const [skill] = normalizeAgentSkills([{ name: 'A', content: 5 }, null]) ?? [];
    expect(skill.name).toBe('A');
    expect(skill.content).toBe('');
    expect(skill.id).toMatch(/^skill-/);
  });
});

describe('agent skills in settings backups', () => {
  const saved = {
    id: 'app-settings' as const,
    ui: { theme: 'system' as const, editorFontSize: 16, sidebarWidth: 280 },
    version: 1,
  };

  it('exports the defaults when none are stored', () => {
    const file = buildSettingsBackup(saved, false);
    expect(file.settings.agentSkills).toEqual(DEFAULT_AGENT_SKILLS);
    expect(file.settings.agentSkillsImplicit).toBe(true);
    const draft = { ...createDefaultDraft(), agentSkillsExplicit: true, agentSkills: [] };
    const restored = applyBackupToDraft(draft, parseSettingsBackup(JSON.parse(JSON.stringify(file))));
    expect(restored.agentSkills).toEqual(DEFAULT_AGENT_SKILLS);
    expect(restored.agentSkillsExplicit).toBe(false);
  });

  it('round-trips custom skills into the draft', () => {
    const custom = [{ id: 'x', name: 'Mine', description: 'Use always.', content: 'Do it.' }];
    const file = parseSettingsBackup(
      JSON.parse(JSON.stringify(buildSettingsBackup({ ...saved, agentSkills: custom }, false))),
    );
    expect(applyBackupToDraft(createDefaultDraft(), file).agentSkills).toEqual(custom);
  });

  it('round-trips an edited and disabled built-in or an intentionally empty list', () => {
    const portrait = DEFAULT_AGENT_SKILLS.find((skill) => skill.id === 'default-portrait-prompt')!;
    for (const agentSkills of [[{ ...portrait, enabled: false, content: 'Keep the original crop.' }], []]) {
      const file = parseSettingsBackup(JSON.parse(JSON.stringify(buildSettingsBackup({ ...saved, agentSkills }, false))));
      const restored = applyBackupToDraft(createDefaultDraft(), file).agentSkills;
      expect(restored).toEqual(agentSkills);
      expect(storableAgentSkills(restored)).toEqual(agentSkills);
    }
  });

  it('keeps the current skills when a backup predates skills', () => {
    const file = buildSettingsBackup(saved, false);
    delete file.settings.agentSkills;
    delete file.settings.agentSkillsImplicit;
    const draft = { ...createDefaultDraft(), agentSkills: [{ id: 'y', name: 'Keep', description: '', content: 'k' }] };
    expect(applyBackupToDraft(draft, parseSettingsBackup(file)).agentSkills).toEqual(draft.agentSkills);
  });
});

describe('agent skill on/off and defaults', () => {
  it('keeps only enabled: false when normalizing', () => {
    const [off, on, junk] =
      normalizeAgentSkills([
        { id: 'a', name: 'A', content: 'x', enabled: false },
        { id: 'b', name: 'B', content: 'x', enabled: true },
        { id: 'c', name: 'C', content: 'x', enabled: 'no' },
      ]) ?? [];
    expect(off.enabled).toBe(false);
    expect('enabled' in on).toBe(false);
    expect('enabled' in junk).toBe(false);
  });

  it('flags a default only when its text differs from the shipped one', () => {
    const [builtin] = cloneDefaultAgentSkills();
    expect(isEditedDefaultSkill(builtin)).toBe(false);
    expect(isEditedDefaultSkill({ ...builtin, enabled: false })).toBe(false);
    expect(isEditedDefaultSkill({ ...builtin, content: 'Mine.' })).toBe(true);
    expect(isEditedDefaultSkill({ id: 'skill-x', name: 'X', description: '', content: 'x' })).toBe(false);
  });
});

describe('activeAgentSkills', () => {
  const mine = [{ id: 'm', name: 'Mine', description: '', content: 'x' }];
  const ui = { theme: 'system' as const, editorFontSize: 16, sidebarWidth: 280 };

  it('gives the stored skills, or the defaults when none are stored', () => {
    expect(activeAgentSkills({ ui, agentSkills: mine })).toBe(mine);
    expect(activeAgentSkills({ ui })).toBe(DEFAULT_AGENT_SKILLS);
    expect(activeAgentSkills(undefined)).toBe(DEFAULT_AGENT_SKILLS);
  });

  it('gives no skills while skills are switched off, the same array each time', () => {
    const off = { ui: { ...ui, agentSkillsEnabled: false }, agentSkills: mine };
    expect(activeAgentSkills(off)).toEqual([]);
    expect(activeAgentSkills(off)).toBe(activeAgentSkills({ ui: { ...ui, agentSkillsEnabled: false } }));
  });

  it('round-trips the switch through a settings backup', () => {
    const saved = { id: 'app-settings' as const, ui: { ...ui, agentSkillsEnabled: false }, version: 1 };
    const file = parseSettingsBackup(JSON.parse(JSON.stringify(buildSettingsBackup(saved, false))));
    expect(file.settings.ui.agentSkillsEnabled).toBe(false);
    expect(applyBackupToDraft(createDefaultDraft(), file).agentSkillsEnabled).toBe(false);
    const legacy = parseSettingsBackup({ ...file, settings: { ...file.settings, ui: { theme: 'system' } } });
    expect(applyBackupToDraft(createDefaultDraft(), legacy).agentSkillsEnabled).toBe(true);
  });
});

describe('storableAgentSkills', () => {
  it('preserves a list equal to the defaults and drops skills left completely blank', () => {
    expect(storableAgentSkills(cloneDefaultAgentSkills())).toEqual(DEFAULT_AGENT_SKILLS);
    const blank = { id: 'b', name: ' ', description: '', content: '' };
    const named = { id: 'n', name: 'Tone', description: '', content: '' };
    expect(storableAgentSkills([blank, ...cloneDefaultAgentSkills()])).toEqual(DEFAULT_AGENT_SKILLS);
    expect(storableAgentSkills([blank, named])).toEqual([named]);
    expect(storableAgentSkills([blank])).toEqual([]);
  });
});
