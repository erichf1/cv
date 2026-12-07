import React, { useLayoutEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Download,
  ListChecks,
  Plus,
  RotateCcw,
  ScrollText,
  Trash2,
  Upload,
} from 'lucide-react';
import type { AgentSkill } from '../../../db/characterTypes';
import { DEFAULT_AGENT_SKILLS } from '../../../db/characterTypes';
import {
  createAgentSkillId,
  findDefaultAgentSkill,
  isEditedDefaultSkill,
} from '../../../services/agentSkills';
import {
  buildSkillExportFile,
  buildSkillExportFilename,
  downloadSkillExport,
  exportableAgentSkills,
  findImportConflicts,
  mergeImportedSkills,
  parseSkillFiles,
  type PortableAgentSkill,
  type SkillImportConflictStrategy,
} from '../../../services/agentSkillTransfer';
import { estimateTokens } from '../../../services/AIService';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { AgentToolGlossary } from '../components/AgentToolGlossary';
import { SettingsCard } from '../components/SettingsCard';
import type { SettingsTabProps } from '../types';
import { useLocale, type Translate } from '../../../i18n';

const INPUT_CLASS =
  'w-full px-3 py-2 border border-border-strong rounded-lg bg-surface text-fg text-sm placeholder:text-fg-subtle focus:outline-none focus:ring-2 focus:ring-accent/50';

const LABEL_CLASS = 'text-[11px] font-semibold uppercase tracking-wider text-fg-subtle';

function skillLabel(skill: AgentSkill, t: Translate): string {
  const name = skill.name.trim();
  if (!name) return t('Untitled skill');
  return findDefaultAgentSkill(skill.id)?.name === skill.name ? t(name) : name;
}

function findRestorableDefaults(skills: readonly AgentSkill[]): AgentSkill[] {
  const takenIds = new Set(skills.map((skill) => skill.id));
  const takenNames = new Set(skills.map((skill) => skill.name.trim().toLowerCase()));
  return DEFAULT_AGENT_SKILLS.filter(
    (builtin) => !takenIds.has(builtin.id) && !takenNames.has(builtin.name.toLowerCase()),
  );
}

function SkillSwitch({ on, label, onToggle }: { on: boolean; label: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={onToggle}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${on ? 'bg-accent' : 'bg-border-strong'}`}
    >
      <span
        className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-surface shadow-sm transition-transform ${
          on ? 'translate-x-4' : ''
        }`}
      />
    </button>
  );
}

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
  }
  return null;
}

function GrowingTextarea({
  value,
  onChange,
  placeholder,
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const scroller = scrollParent(el);
    const fit = () => {
      const top = scroller?.scrollTop;
      el.style.height = 'auto';
      // Growing can add the panel's scrollbar, which narrows the box and wraps more lines.
      for (let pass = 0; pass < 3 && el.offsetHeight !== el.scrollHeight + 2; pass++) {
        el.style.height = `${el.scrollHeight + 2}px`;
      }
      if (scroller && top != null) scroller.scrollTop = top;
    };
    fit();
    let width = el.clientWidth;
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            if (el.clientWidth === width) return;
            width = el.clientWidth;
            fit();
          })
        : null;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [value]);
  return (
    <textarea
      ref={ref}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      rows={4}
      placeholder={placeholder}
      aria-label={ariaLabel}
      className={`${INPUT_CLASS} resize-none overflow-hidden leading-relaxed`}
    />
  );
}

const ACTION_BTN_CLASS =
  'inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50';

function formatImportToast(added: readonly AgentSkill[], replaced: readonly AgentSkill[], t: Translate): string {
  if (added.length === 1 && replaced.length === 0) return t('Imported "{name}".', { name: added[0].name });
  if (replaced.length === 1 && added.length === 0) return t('Replaced "{name}".', { name: replaced[0].name });
  if (replaced.length === 0) return t('Imported {count} skills.', { count: added.length });
  if (added.length === 0) return t('Replaced {count} skills.', { count: replaced.length });
  return t('Imported {count} skills ({replaced} replaced).', { count: added.length + replaced.length, replaced: replaced.length });
}

function formatConflictMessage(conflicts: readonly string[], t: Translate): string {
  if (conflicts.length === 1) {
    return t('Replace updates the existing skill in place. Keep both adds a copy with a new name.');
  }
  const preview = conflicts
    .slice(0, 3)
    .map((name) => `"${name}"`)
    .join(', ');
  const tail = conflicts.length > 3 ? t(', and {count} more', { count: conflicts.length - 3 }) : '';
  return t('Matches: {preview}{tail}. Replace updates existing skills in place. Keep both adds copies with new names.', { preview, tail });
}

export const SkillsTab: React.FC<SettingsTabProps> = ({ draft, setDraft, addToast }) => {
  const { t } = useLocale();
  const [openId, setOpenId] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [pendingResetId, setPendingResetId] = useState<string | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [importError, setImportError] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<{
    skills: PortableAgentSkill[];
    conflicts: string[];
  } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const skills = draft.agentSkills;
  const skillsOn = draft.agentSkillsEnabled;

  const exportable = exportableAgentSkills(skills);
  const customExportable = exportable.filter(
    (skill) => !findDefaultAgentSkill(skill.id) || isEditedDefaultSkill(skill),
  );
  const selectedExportable = exportable.filter((skill) => selectedIds.has(skill.id));

  /** Switches the open editor, dropping the one being left if nothing was typed into it. */
  const openSkill = (id: string | null) => {
    const leaving = openId;
    if (leaving && leaving !== id) {
      setDraft((prev) => ({
        ...prev,
        agentSkills: prev.agentSkills.filter(
          (skill) =>
            skill.id !== leaving || !!(skill.name.trim() || skill.description.trim() || skill.content.trim()),
        ),
      }));
    }
    setOpenId(id);
  };

  const patchSkill = (id: string, patch: Partial<AgentSkill>) => {
    setDraft((prev) => ({
      ...prev,
      agentSkillsExplicit: true,
      agentSkills: prev.agentSkills.map((skill) => (skill.id === id ? { ...skill, ...patch } : skill)),
    }));
  };

  const toggleSkill = (skill: AgentSkill) => {
    setDraft((prev) => ({
      ...prev,
      agentSkillsExplicit: true,
      agentSkills: prev.agentSkills.map((item) => {
        if (item.id !== skill.id) return item;
        if (item.enabled !== false) return { ...item, enabled: false };
        const next = { ...item };
        delete next.enabled;
        return next;
      }),
    }));
  };

  const addSkill = () => {
    setSelectMode(false);
    setImportError(null);
    const id = createAgentSkillId();
    setDraft((prev) => ({
      ...prev,
      agentSkills: [{ id, name: '', description: '', content: '' }, ...prev.agentSkills],
    }));
    openSkill(id);
  };

  const deleteSkill = (id: string) => {
    setDraft((prev) => ({
      ...prev,
      agentSkillsExplicit: prev.agentSkillsExplicit || prev.agentSkills.some((skill) =>
        skill.id === id && !!(skill.name.trim() || skill.description.trim() || skill.content.trim())),
      agentSkills: prev.agentSkills.filter((skill) => skill.id !== id),
    }));
    if (openId === id) setOpenId(null);
  };

  const resetSkill = (id: string) => {
    const builtin = findDefaultAgentSkill(id);
    if (!builtin) return;
    patchSkill(id, { name: builtin.name, description: builtin.description, content: builtin.content });
  };

  const exportSkills = (targets: readonly AgentSkill[]) => {
    try {
      const file = buildSkillExportFile(targets);
      const filename = buildSkillExportFilename(file.skills);
      downloadSkillExport(file, filename);
      addToast?.(
        'success',
        file.skills.length === 1
          ? t('Exported "{name}".', { name: file.skills[0].name })
          : t('Exported {length} skills.', { length: file.skills.length }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to export skills.';
      addToast?.('error', message);
    }
  };

  const enterSelectMode = () => {
    openSkill(null);
    setImportError(null);
    setSelectedIds(new Set());
    setSelectMode(true);
  };

  const toggleSelected = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const applyImport = (incoming: readonly PortableAgentSkill[], strategy: SkillImportConflictStrategy) => {
    const result = mergeImportedSkills(skills, incoming, strategy);
    if (result.added.length || result.replaced.length) {
      setDraft((prev) => ({ ...prev, agentSkills: result.skills, agentSkillsExplicit: true }));
    }
    setSelectMode(false);
    setImportError(null);
    if (result.added.length === 1 && result.replaced.length === 0) {
      setOpenId(result.added[0].id);
    } else if (result.replaced.length === 1 && result.added.length === 0) {
      setOpenId(result.replaced[0].id);
    }
    addToast?.('success', formatImportToast(result.added, result.replaced, t));
  };

  const handleImportFiles = async (fileList: FileList) => {
    setImportError(null);
    try {
      const entries = await Promise.all(
        Array.from(fileList).map(async (file) => ({ name: file.name, text: await file.text() })),
      );
      const incoming = parseSkillFiles(entries);
      const conflicts = findImportConflicts(skills, incoming);
      if (conflicts.length > 0) {
        setPendingImport({ skills: incoming, conflicts });
      } else {
        applyImport(incoming, 'keep-both');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not read that skill file.';
      setImportError(message);
      addToast?.('error', message);
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const missingDefaults = findRestorableDefaults(skills);

  const restoreDefaults = () => {
    setDraft((prev) => ({
      ...prev,
      agentSkillsExplicit: true,
      agentSkills: [...prev.agentSkills, ...findRestorableDefaults(prev.agentSkills).map((skill) => ({ ...skill }))],
    }));
  };

  const pendingDelete = skills.find((skill) => skill.id === pendingDeleteId);
  const pendingReset = skills.find((skill) => skill.id === pendingResetId);

  return (
    <div className="space-y-4">
      <SettingsCard>
        <div className="mb-1 flex items-center gap-2">
          <ScrollText className="h-4 w-4 text-fg-muted" aria-hidden />
          <h3 className="text-sm font-semibold text-fg">{t('Agent skills')}</h3>
          <SkillSwitch
            on={skillsOn}
            label={t('Use skills')}
            onToggle={() => setDraft((prev) => ({ ...prev, agentSkillsEnabled: !prev.agentSkillsEnabled }))}
          />
          <button type="button" onClick={addSkill} className={`ml-auto ${ACTION_BTN_CLASS}`}>
            <Plus className="h-3.5 w-3.5" aria-hidden />
            {t('New')}
          </button>
        </div>
        <p className="mb-3 text-xs text-fg-muted">
          {t('The Agent loads a skill when your request matches its "when to use" line. Type @ and a skill name in the Agent chat to use one directly.')}
        </p>

        <input
          ref={fileRef}
          type="file"
          accept=".json,.md,application/json,text/markdown"
          multiple
          className="hidden"
          aria-label={t('Import agent skills')}
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              void handleImportFiles(e.target.files);
            }
          }}
        />

        {selectMode ? (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
            <span className="text-xs font-medium text-fg">
              {selectedExportable.length}{' '}{t('selected')}
            </span>
            <span className="text-xs text-fg-subtle" aria-hidden>
              ·
            </span>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set(exportable.map((skill) => skill.id)))}
              className="text-xs font-medium text-fg-muted hover:text-fg"
            >
              {t('All')}
            </button>
            {customExportable.length > 0 && customExportable.length < exportable.length && (
              <button
                type="button"
                onClick={() => setSelectedIds(new Set(customExportable.map((skill) => skill.id)))}
                className="text-xs font-medium text-fg-muted hover:text-fg"
              >
                {t('Custom')}
              </button>
            )}
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-xs font-medium text-fg-muted hover:text-fg"
            >
              {t('None')}
            </button>
            <div className="flex-1" />
            <button
              type="button"
              onClick={() => setSelectMode(false)}
              className={ACTION_BTN_CLASS}
            >
              {t('Cancel')}
            </button>
            <button
              type="button"
              disabled={selectedExportable.length === 0}
              onClick={() => {
                exportSkills(selectedExportable);
                setSelectMode(false);
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" aria-hidden />
              {t('Export (')}{selectedExportable.length})
            </button>
          </div>
        ) : (
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className={ACTION_BTN_CLASS}
            >
              <Upload className="h-3.5 w-3.5" aria-hidden />
              {t('Import')}
            </button>
            <button
              type="button"
              disabled={exportable.length === 0}
              onClick={() => exportSkills(exportable)}
              className={ACTION_BTN_CLASS}
            >
              <Download className="h-3.5 w-3.5" aria-hidden />
              {t('Export all')}
            </button>
            <button
              type="button"
              disabled={exportable.length === 0}
              onClick={enterSelectMode}
              className={ACTION_BTN_CLASS}
            >
              <ListChecks className="h-3.5 w-3.5" aria-hidden />
              {t('Select to export')}
            </button>
          </div>
        )}

        {importError && (
          <p role="alert" className="mb-3 flex items-start gap-2 text-xs leading-relaxed text-danger">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            {t(importError)}
          </p>
        )}

        <div className={skillsOn ? '' : 'opacity-50'}>
          {skills.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-sm text-fg-muted">
              {t('No skills. Add one to give the Agent instructions for a kind of task.')}
            </p>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {skills.map((skill) => {
                const on = skill.enabled !== false;
                const isOpen = !selectMode && openId === skill.id;
                const tokens = estimateTokens(skill.content);
                const builtin = findDefaultAgentSkill(skill.id);
                const edited = isEditedDefaultSkill(skill);
                const label = skillLabel(skill, t);
                const description = builtin?.description === skill.description
                  ? t(skill.description)
                  : skill.description.trim();
                const canExport = skill.name.trim().length > 0;
                const toggleOpen = () => openSkill(isOpen ? null : skill.id);

                if (selectMode) {
                  const checked = canExport && selectedIds.has(skill.id);
                  return (
                    <li key={skill.id} className="px-3 py-2.5">
                      <label
                        className={`flex items-center gap-3 ${
                          canExport ? 'cursor-pointer' : 'cursor-not-allowed opacity-50'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={!canExport}
                          onChange={() => toggleSelected(skill.id)}
                          aria-label={t('Select {value1} for export', { value1: label })}
                          className="h-4 w-4 shrink-0 rounded border-border-strong accent-accent"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-fg">
                            {label}
                          </span>
                          <span className="block truncate text-xs text-fg-subtle">
                            {canExport
                              ? description || t('No "when to use" line')
                              : t('Name this skill to export it')}
                          </span>
                        </span>
                        {tokens > 0 && (
                          <span className="shrink-0 text-[11px] text-fg-subtle">~{tokens}{' '}{t('tok')}</span>
                        )}
                      </label>
                    </li>
                  );
                }

                if (!isOpen) {
                  return (
                    <li key={skill.id} className="flex items-center gap-3 px-3 py-2.5">
                      <SkillSwitch on={on} label={t('Use {value1}', { value1: label })} onToggle={() => toggleSkill(skill)} />
                      <button
                        type="button"
                        onClick={toggleOpen}
                        aria-expanded={false}
                        className="group flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <span className="min-w-0 flex-1">
                          <span
                            className={`block truncate text-sm font-medium group-hover:text-fg ${
                              on ? 'text-fg' : 'text-fg-muted'
                            }`}
                          >
                            {label}
                          </span>
                          <span className="block truncate text-xs text-fg-subtle">
                            {description || t('No "when to use" line')}
                          </span>
                        </span>
                        {tokens > 0 && (
                          <span className="shrink-0 text-[11px] text-fg-subtle">~{tokens}{' '}{t('tok')}</span>
                        )}
                        <ChevronDown className="h-4 w-4 shrink-0 text-fg-subtle" aria-hidden />
                      </button>
                    </li>
                  );
                }

                return (
                  <li key={skill.id} className="bg-muted/40">
                    <div className="flex items-center gap-3 px-3 pt-2.5 pb-2">
                      <SkillSwitch on={on} label={t('Use {value1}', { value1: label })} onToggle={() => toggleSkill(skill)} />
                      <input
                        value={skill.name}
                        onChange={(e) => patchSkill(skill.id, { name: e.target.value })}
                        maxLength={60}
                        placeholder={t('Skill name')}
                        aria-label={t('Skill name')}
                        autoFocus={!skill.name}
                        className={`${INPUT_CLASS} py-1.5 font-medium`}
                      />
                      <button
                        type="button"
                        onClick={toggleOpen}
                        aria-expanded
                        aria-label={t('Close skill')}
                        title={t('Close')}
                        className="shrink-0 rounded-md p-1 text-fg-subtle hover:bg-hover hover:text-fg"
                      >
                        <ChevronUp className="h-4 w-4" aria-hidden />
                      </button>
                    </div>
                    <div className="space-y-3 px-3 pb-3">
                      <label className="flex flex-col gap-1">
                        <span className={LABEL_CLASS}>{t('When to use')}</span>
                        <input
                          value={skill.description}
                          onChange={(e) => patchSkill(skill.id, { description: e.target.value })}
                          maxLength={200}
                          placeholder={t('Use when writing or revising greetings.')}
                          className={INPUT_CLASS}
                        />
                      </label>
                      <div className="flex flex-col gap-1">
                        <span className={LABEL_CLASS}>
                          {t('Instructions')}{tokens > 0 ? t(' · ~{tokens} tokens when loaded', { tokens }) : ''}
                        </span>
                        <GrowingTextarea
                          value={skill.content}
                          onChange={(content) => patchSkill(skill.id, { content })}
                          placeholder={t('Steps, rules, and examples the Agent should follow for this task.')}
                          ariaLabel="Instructions"
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="flex-1 text-xs text-fg-subtle">
                          {builtin ? (edited ? t('Default skill · edited') : t('Default skill')) : ''}
                        </span>
                        <button
                          type="button"
                          disabled={!canExport}
                          onClick={() => exportSkills([skill])}
                          className={ACTION_BTN_CLASS}
                        >
                          <Download className="h-3.5 w-3.5" aria-hidden />
                          {t('Export')}
                        </button>
                        {edited && (
                          <button
                            type="button"
                            onClick={() => setPendingResetId(skill.id)}
                            className={ACTION_BTN_CLASS}
                          >
                            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                            {t('Reset to default')}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setPendingDeleteId(skill.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs font-medium text-danger transition-colors hover:bg-danger-soft"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden />
                          {t('Delete')}
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {missingDefaults.length > 0 && (
            <button
              type="button"
              onClick={restoreDefaults}
              className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-fg-muted hover:text-fg"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden />
              {t('Add back')}{' '}{missingDefaults.length === 1 ? t('1 default skill') : t('{length} default skills', { length: missingDefaults.length })}
            </button>
          )}
        </div>
      </SettingsCard>

      <AgentToolGlossary />

      {pendingDelete && (
        <ConfirmDialog
          open
          title={t('Delete "{value1}"?', { value1: skillLabel(pendingDelete, t) })}
          message={
            findDefaultAgentSkill(pendingDelete.id)
              ? t('You can add the default skills back from this tab.')
              : t('The skill and its instructions will be removed. This cannot be undone.')
          }
          confirmLabel={t('Delete')}
          variant="danger"
          onConfirm={() => {
            deleteSkill(pendingDelete.id);
            setPendingDeleteId(null);
          }}
          onCancel={() => setPendingDeleteId(null)}
        />
      )}

      {pendingReset && (
        <ConfirmDialog
          open
          title={t('Reset "{value1}" to default?', { value1: skillLabel(pendingReset, t) })}
          message={t('Your changes to its name, when-to-use line, and instructions will be replaced with the default text.')}
          confirmLabel={t('Reset')}
          variant="danger"
          onConfirm={() => {
            resetSkill(pendingReset.id);
            setPendingResetId(null);
          }}
          onCancel={() => setPendingResetId(null)}
        />
      )}

      {pendingImport && (
        <ConfirmDialog
          open
          title={
            pendingImport.conflicts.length === 1
              ? t('Skill "{value1}" already exists', { value1: pendingImport.conflicts[0] })
              : t('{length} skills already exist', { length: pendingImport.conflicts.length })
          }
          message={formatConflictMessage(pendingImport.conflicts, t)}
          confirmLabel={t('Replace')}
          secondaryLabel={t('Keep both')}
          onConfirm={() => {
            applyImport(pendingImport.skills, 'replace');
            setPendingImport(null);
          }}
          onSecondary={() => {
            applyImport(pendingImport.skills, 'keep-both');
            setPendingImport(null);
          }}
          onCancel={() => setPendingImport(null)}
        />
      )}
    </div>
  );
};
