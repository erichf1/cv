import type { Ref } from 'react';
import type { ChangeSet } from '@codemirror/state';
import type { BodyAcceptance, BodyDraftStep, BodyReadStep, BodyRevision, ManualBodyConflict, ManualBodyDraft } from '../../../services/lorebookBodyChanges';
import type { EmbeddedBookReplacementDecision, EmbeddedDraftBase, VaultBookEdit, VaultBookRevision, VaultKeyEdit } from '../../../services/LorebookAttachmentService';
import type {
  AIConfig,
  Character,
  CharacterBook,
  CharacterSection,
  CustomContextMeta,
  LorebookEntry,
  LorebookEntryIdentityRemap,
  PromptModelMap,
  PromptSettings,
  RoleplayHighlightSettings,
  SamplerSettings,
  SpellcheckSettings,
  VaultLorebook,
} from '../../../db/characterTypes';

export interface LorebookCustomContextControls {
  ownerId: string;
  meta: CustomContextMeta;
  onSetEnabled: (enabled: boolean) => Promise<void>;
  onSave: (input: { content: string; enabled: boolean }) => Promise<void>;
  onClear: () => Promise<void>;
}

interface LorebookEditorOptions {
  lorebook: CharacterBook | undefined;
  deleteDraft?: {
    prepare: () => Promise<EmbeddedDraftBase | null>;
    save: (draft: EmbeddedDraftBase) => Promise<Character | void>;
  };
  onExport?: () => Promise<void>;
  setSelectedText: (text: string) => void;
  contextSectionIds: CharacterSection[];
  aiConfig: AIConfig;
  samplerSettings: SamplerSettings;
  promptSettings: PromptSettings;
  promptModels?: PromptModelMap;
  getContextContent: (sectionIds: CharacterSection[]) => string[] | Promise<string[]>;
  activeSection: string;
  fontSize?: number;
  onFontSizeChange?: (size: number) => void;
  characterName?: string;
  spellcheck?: SpellcheckSettings;
  markdownImageOpenLinks?: boolean;
  roleplayHighlight?: RoleplayHighlightSettings;
  /** Standalone vault books only — not used for character-embedded lorebooks */
  customContext?: LorebookCustomContextControls;
  /** Character workspace only — compact attach control in the entry header */
  attachment?: LorebookAttachmentControls;
  draftBase?: EmbeddedDraftBase;
  /** Select this entry id when nonce changes (Agent tool-line navigation). */
  focusEntry?: { id: number; nonce: number; focusEditor?: boolean } | null;
}

export type LorebookEditorProps = LorebookEditorOptions & (
  { onChange: (lorebook: CharacterBook, draft?: EmbeddedDraftBase) => void | Promise<Character | void>; vaultDraft?: never }
  | { onChange?: never; vaultDraft: {
    revision: VaultBookRevision;
    onSave: (edit: VaultBookEdit, drafts?: VaultKeyDraft[]) => Promise<VaultLorebook | undefined>;
    bodyConflicts?: readonly ManualBodyConflict[];
    dismissBodyConflict?: (conflict: ManualBodyConflict) => void;
  } }
);

export interface LorebookAttachmentControls {
  characterId: string;
  embeddedBook: CharacterBook | undefined;
  onCopyIntoEmbedded: (book: CharacterBook, mode: 'replace' | 'merge', decision: EmbeddedBookReplacementDecision, embedded?: CharacterBook) => Promise<void>;
}

export interface LorebookEntryListItemProps {
  entry: LorebookEntry;
  index: number;
  tokenCount: number;
  isSelected: boolean;
  isContextEnabled: boolean;
  /** Handlers take the entry id so the parent can pass stable functions and memo holds. */
  onSelect: (entryId: number) => void;
  onDelete: (entryId: number) => void;
  onDuplicate: (entryId: number) => void;
  onToggleContext: (entryId: number) => void;
}

export type LorebookKeyField = VaultKeyEdit['field'];
export type VaultKeyDraft = VaultKeyEdit & { text: string };

export interface EntryActionTarget {
  entry: LorebookEntry;
  wasSaved: boolean;
  base?: EmbeddedDraftBase;
  vaultRevision?: VaultBookRevision;
}

export type EntryPatchCapture = Pick<EntryActionTarget, 'entry' | 'vaultRevision'> & {
  optimisticRemap?: LorebookEntryIdentityRemap;
  bodyChanges?: ChangeSet;
  bodyToken?: symbol;
  bodyRevision?: BodyRevision;
  bodyAcceptance?: BodyAcceptance;
  bodyDraft?: ManualBodyDraft;
  resolvedBodyConflict?: ManualBodyConflict;
};

export interface LorebookEntryDetailProps {
  focusEditorNonce?: number;
  entry: LorebookEntry;
  savedEntry?: LorebookEntry;
  addedEntry?: { row: LorebookEntry; base?: BodyRevision };
  savedRevision?: BodyRevision;
  getBodyPath: (base: BodyRevision, row: LorebookEntry, wasSaved: boolean) => readonly BodyReadStep[] | null | undefined;
  optimisticBodySteps?: BodyDraftStep[];
  /** All book entries (parent draft); open entry is merged with live draft for recursion stats. */
  allEntries: LorebookEntry[];
  onPersistUpdate: (id: number, patch: Partial<LorebookEntry>, draft?: EmbeddedDraftBase, capture?: EntryPatchCapture) => void;
  captureEntry: (entry: LorebookEntry, base?: EmbeddedDraftBase) => EntryActionTarget;
  matchesEntryCapture: (capture: EntryActionTarget) => boolean;
  beginKeyGeneration: (entry: LorebookEntry) => (keys: string[]) => void;
  draftBase?: EmbeddedDraftBase;
  draftFlushRef: Ref<() => void>;
  keyInputs: Partial<Record<LorebookKeyField, string>>;
  onKeyChange: (field: LorebookKeyField, text: string, entry: LorebookEntry) => void;
  onKeyBlur: (field: LorebookKeyField) => void;
  onOpenRecursionMap: () => void; // opens map on ego tab
  aiConfig: AIConfig;
  samplerSettings: SamplerSettings;
  promptSettings: PromptSettings;
  promptModels?: PromptModelMap;
  getContextContent: (sectionIds: CharacterSection[]) => string[] | Promise<string[]>;
  contextSectionIds: CharacterSection[];
  setSelectedText: (text: string) => void;
  fontSize?: number;
  onFontSizeChange?: (size: number) => void;
  spellcheck?: SpellcheckSettings;
  markdownImageOpenLinks?: boolean;
  roleplayHighlight?: RoleplayHighlightSettings;
  isOptionsOpen: boolean;
  onOptionsOpenChange: (open: boolean) => void;
}

export type ContextUsageStatus = 'good' | 'warning' | 'danger';

export interface ContextUsageSummary {
  included: number;
  tokens: number;
  limit: number;
  percentage: number;
  status: ContextUsageStatus;
}
