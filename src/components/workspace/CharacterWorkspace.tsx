/**
 * @fileoverview Character workspace for editing character cards with AI integration.
 * Updated with docked side panels for AI Context and Ask AI.
 * @module @components/workspace/CharacterWorkspace
 */

import React, { useState, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { CharacterAgentChat, useAgentActivity, type AgentToolTarget, type ChatWorkspaceIntent } from '../../agent';
import { useCharacterContext, CharacterEditorProvider, useCharacterEditorContext } from '../../context';
import type { Character, CharacterBook, CharacterSection, CharacterSpec, SectionMeta } from '../../db/characterTypes';
import { createEmptyCharacterBook, DEFAULT_EXPORT_CHECKLIST } from '../../db/characterTypes';
import { useChatPanelMode } from '../../hooks/useChatPanelMode';
import { downloadBlob } from '../../utils/downloadBlob';
import { formatDownloadFilename } from '../../utils/downloadFilename';
import { isImeComposing } from '../../utils/imeComposing';
import { generateThumbnail } from '../../utils/thumbnail';
import { SectionEditor } from '../editor/SectionEditor';
import { ChatEditorHandoffSuperseded, completeChatEditorHandoff, registerChatEditor } from '../../utils/chatSessionFlush';
import { flushLorebookDraft } from '../editor/lorebook/draftFlush';
import { ContextPanel } from '../ai/ContextPanel';
import { AIChatPanel } from '../ai/AIChatPanel';
import { ChatModeSwitch } from '../ai/ChatModeSwitch';
import { usePersistedPanelWidth } from '../ai/hooks';
import { CharacterSettingsPanel } from '../settings/CharacterSettingsPanel';
import { CharacterHistoryModal } from '../history/CharacterHistoryModal';
import { FindReplaceModal } from '../editor/FindReplaceModal';
import { showUndoneToast, showUndoRefusedToast, useFindReplace } from '../editor/useFindReplace';
import { invertBodyChanges, sameFindReplaceCard, type FindReplaceBodyChanges, type FindReplaceCard } from '../../services/findReplace';
import { diffEmbeddedBook } from '../../services/embeddedBookEdits';
import { estimateCharacterCardTokens, formatTokenEstimate } from '../../services/AIService';
import { characterExportService } from '../../services/CharacterExportService';
import { characterSnapshotService } from '../../services/CharacterSnapshotService';
import {
  captureEmbeddedDraftBase, EmbeddedBookDecisionExpired, EmbeddedDraftConflict,
  lorebookAttachmentService, type EmbeddedBookReplacementDecision,
} from '../../services/LorebookAttachmentService';
import { checkCardForExport, type ExportCheckFinding } from '../../services/exportChecklist';
import { translateDocument } from '../../i18n/translateDocument';
import { ExportChecklistDialog } from '../ui/ExportChecklistDialog';
import { showEphemeralToast } from '../../utils/ephemeralToast';
import { showLinkedLorebookConflicts } from '../../utils/linkedLorebookFeedback';
import {
  ArrowLeft,
  Check,
  Image,
  Type,
  FileText,
  User,
  Map,
  MessageCircle,
  MessagesSquare,
  Terminal,
  History,
  Eye,
  Puzzle,
  Download,
  Trash2,
  Upload,
  Settings,
  Link,
  NotebookPen,
  UserCircle,
  Tag,
  Tags,
  PanelLeft,
  PanelRight,
  Sparkles,
  MessageSquare,
  ChevronDown,
  Book,
  AlertCircle,
  X,
  FileJson,
  Search,
  Image as ImageIcon,
} from 'lucide-react';
import { ConfirmDeleteDialog } from '../editor/ConfirmDeleteDialog';
import { useLocale } from '../../i18n';

interface ToastNotification {
  id: string;
  type: 'success' | 'info' | 'error';
  title: string;
  message: string;
}

function ToastContainer({
  toasts,
  onRemove,
}: {
  toasts: ToastNotification[];
  onRemove: (id: string) => void;
}): React.ReactElement {
  const { t } = useLocale();
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-100 flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2">
      {toasts.map(toast => (
        <div
          key={toast.id}
          className={`pointer-events-auto flex items-start gap-3 rounded-2xl border px-4 py-3 shadow-xl ring-1 ring-border/40 transition-all duration-300 animate-in slide-in-from-right backdrop-blur-sm ${
            toast.type === 'success'
              ? 'border-success/40 bg-success-soft text-success-soft-fg'
              : toast.type === 'error'
                ? 'border-danger/40 bg-danger-soft text-danger-soft-fg'
                : 'border-warning/40 bg-warning-soft text-warning-soft-fg'
          }`}
        >
          <div className={`mt-0.5 rounded-full p-1 ${
            toast.type === 'success'
              ? 'bg-success-soft text-success-soft-fg'
              : toast.type === 'error'
                ? 'bg-danger-soft text-danger-soft-fg'
                : 'bg-warning-soft text-warning-soft-fg'
          }`}>
            {toast.type === 'success' ? <Check className="h-3.5 w-3.5" /> : <AlertCircle className="h-3.5 w-3.5" />}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold">{t(toast.title)}</p>
            <p className="text-sm opacity-90">{t(toast.message)}</p>
          </div>
          <button
            type="button"
            onClick={() => onRemove(toast.id)}
            className="rounded p-1 hover:bg-hover"
            aria-label={t('Dismiss notification')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}

// Icon mapping
const iconMap: Record<string, React.ElementType> = {
  Image,
  Type,
  FileText,
  User,
  Map,
  MessageCircle,
  MessageSquare,
  MessagesSquare,
  Terminal,
  History,
  Eye,
  Puzzle,
  Link,
  NotebookPen,
  UserCircle,
  Tag,
  Tags,
  Book,
};

/**
 * Horizontal Section Tabs component - Tabs above the editor
 */
interface SectionTabsProps {
  activeSection: CharacterSection;
  onSectionChange: (section: CharacterSection) => void;
  sections: SectionMeta[];
  inert: boolean;
}

function SectionTabs({ activeSection, onSectionChange, sections, inert }: SectionTabsProps): React.ReactElement {
  const { t } = useLocale();
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const dropdownRef = React.useRef<HTMLDivElement>(null);
  const portalRef = React.useRef<HTMLDivElement>(null);
  const desktopTabsRef = React.useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = desktopTabsRef.current;
    if (!container) return;

    const handleDesktopTabsWheel = (event: WheelEvent) => {
      if (container.scrollWidth <= container.clientWidth) return;

      const horizontalDelta =
        Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (horizontalDelta === 0) return;

      event.preventDefault();
      container.scrollLeft += horizontalDelta;
    };

    // React's wheel event can be passive depending on runtime/build; attach native listener so preventDefault is legal.
    container.addEventListener('wheel', handleDesktopTabsWheel, { passive: false });
    return () => container.removeEventListener('wheel', handleDesktopTabsWheel);
  }, []);

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      // Don't close if clicking inside the dropdown button or the portal content
      const isInsideDropdown = dropdownRef.current?.contains(target);
      const isInsidePortal = portalRef.current?.contains(target);
      
      if (!isInsideDropdown && !isInsidePortal) {
        setIsDropdownOpen(false);
      }
    };

    if (isDropdownOpen) {
      document.addEventListener('click', handleClickOutside);
    }
    return () => document.removeEventListener('click', handleClickOutside);
  }, [isDropdownOpen]);

  const activeSectionData = sections.find(s => s.id === activeSection);
  const ActiveIcon = activeSectionData ? iconMap[activeSectionData.icon] || FileText : FileText;

  return (
    <div inert={inert} data-workspace-chrome className="border-b border-border bg-surface/60 backdrop-blur-xl shrink-0">
      {/* Desktop: Horizontal tabs */}
      <div
        ref={desktopTabsRef}
        className="hidden md:block overflow-x-auto scrollbar-thin"
      >
        <div className="flex items-center gap-1 px-4 py-2 w-max mx-auto">
          {sections.map((section) => {
            const Icon = iconMap[section.icon] || FileText;
            const isActive = activeSection === section.id;
            
            return (
              <button
                key={section.id}
                onClick={() => onSectionChange(section.id)}
                className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-medium transition-all whitespace-nowrap
                  ${isActive 
                    ? 'bg-accent text-accent-fg shadow-sm' 
                    : 'text-fg-muted hover:bg-accent-soft hover:text-accent'
                  }`}
              >
                <Icon className="w-4 h-4" />
                {t(section.label)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Mobile: Dropdown */}
      <div className="md:hidden relative" ref={dropdownRef}>
        <button
          onClick={() => setIsDropdownOpen(!isDropdownOpen)}
          className="flex items-center justify-between w-full px-4 py-3 text-left hover:bg-accent-soft transition-colors"
        >
          <div className="flex items-center gap-2">
            <ActiveIcon className="w-4 h-4 text-accent" />
            <span className="font-medium text-fg">
              {activeSectionData ? t(activeSectionData.label) : t('Select Section')}
            </span>
          </div>
          <ChevronDown className={`w-4 h-4 text-fg-muted transition-transform ${isDropdownOpen ? 'rotate-180' : ''}`} />
        </button>

        {isDropdownOpen && !inert && createPortal(
          <div 
            ref={portalRef}
            className="fixed inset-x-0 top-26.25 z-9999 bg-surface border-b border-border shadow-lg max-h-[50vh] overflow-y-auto md:hidden"
          >
            {sections.map((section) => {
              const Icon = iconMap[section.icon] || FileText;
              const isActive = activeSection === section.id;
              
              return (
                <button
                  key={section.id}
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onSectionChange(section.id);
                    setIsDropdownOpen(false);
                  }}
                  className={`flex items-center gap-2 w-full px-4 py-3 text-sm transition-colors
                    ${isActive 
                      ? 'bg-accent-soft text-accent font-medium' 
                      : 'text-fg-muted hover:bg-accent-soft hover:text-accent'
                    }`}
                >
                  <Icon className={`w-4 h-4 ${isActive ? 'text-accent' : ''}`} />
                  {t(section.label)}
                </button>
              );
            })}
          </div>,
          document.body
        )}
      </div>
    </div>
  );
}

/**
 * ImageEditor component - For image section
 */
function ImageEditor(): React.ReactElement {
  const { t } = useLocale();
  const { currentCharacter, updateCharacter } = useCharacterEditorContext();
  const [isDragging, setIsDragging] = React.useState(false);
  const [isConfirmingRemove, setIsConfirmingRemove] = React.useState(false);
  const [pendingReplacement, setPendingReplacement] = React.useState<File | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const hasImage = !!currentCharacter?.imageData;

  const handleFileSelect = React.useCallback(async (file: File) => {
    if (!file.type.startsWith('image/')) {
      showEphemeralToast({ type: 'error', title: t('Invalid file'), message: t('Please select an image file.') });
      return;
    }

    const reader = new FileReader();
    reader.onload = async (e) => {
      const result = e.target?.result as string;
      if (currentCharacter && result) {
        const thumbnailData = await generateThumbnail(result);
        void updateCharacter({ imageData: result, thumbnailData });
      }
    };
    reader.readAsDataURL(file);
  }, [currentCharacter, t, updateCharacter]);

  // A dropped or pasted image replaces the current one only after a confirm.
  const offerImage = React.useCallback((file: File) => {
    if (hasImage && file.type.startsWith('image/')) {
      setPendingReplacement(file);
      return;
    }
    void handleFileSelect(file);
  }, [handleFileSelect, hasImage]);

  React.useEffect(() => {
    const handlePaste = (event: ClipboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea'))) return;
      const file = Array.from(event.clipboardData?.files ?? []).find((item) => item.type.startsWith('image/'));
      if (!file) return;
      event.preventDefault();
      offerImage(file);
    };
    document.addEventListener('paste', handlePaste);
    return () => document.removeEventListener('paste', handlePaste);
  }, [offerImage]);

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    
    const file = e.dataTransfer.files[0];
    if (file) {
      offerImage(file);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsDragging(false);
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      void handleFileSelect(file);
    }
  };

  const openFilePicker = () => fileInputRef.current?.click();

  return (
    <div className="space-y-6">
      <h2 className="text-xl font-bold text-fg">{t('Character Image')}</h2>
      
      {/* Image Preview */}
      <div
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        className="flex flex-col items-center gap-2"
      >
        {hasImage ? (
          <img
            src={currentCharacter?.imageData}
            alt={currentCharacter?.name}
            className={`w-96 h-96 max-w-full max-h-[60vh] object-contain rounded-2xl border-2 shadow-lg transition-colors duration-200 ${
              isDragging ? 'border-accent' : 'border-border'
            }`}
          />
        ) : (
          <button
            type="button"
            onClick={openFilePicker}
            className={`w-96 h-96 max-w-full max-h-[60vh] rounded-2xl border-2 border-dashed 
              ${isDragging 
                ? 'border-accent bg-muted/50' 
                : 'border-border-strong bg-bg/30 hover:border-accent/50'
              }
              flex flex-col items-center justify-center gap-3 transition-colors duration-200`}
          >
            <Image className="w-16 h-16 text-fg-subtle" />
            <span className="text-sm text-fg-muted text-center px-4">
              {t('Drag and drop an image here')}<br />{t('or click to browse')}
            </span>
          </button>
        )}
        <p className="text-xs text-fg-subtle text-center">
          {hasImage ? t('Drop or paste an image to replace this one.') : t('You can also paste an image.')}
        </p>
      </div>

      {/* Upload Button */}
      <div className="flex flex-wrap justify-center gap-2">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          onChange={handleInputChange}
          className="hidden"
        />
        <button
          type="button"
          onClick={openFilePicker}
          className="inline-flex items-center gap-2 px-4 py-2 bg-accent hover:opacity-90 text-white rounded-xl font-medium transition-colors duration-200"
        >
          <Upload className="w-4 h-4" />
          {hasImage ? t('Change Image') : t('Upload Image')}
        </button>
        {hasImage && (
          <button
            type="button"
            onClick={() => setIsConfirmingRemove(true)}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-xl border border-border font-medium text-fg-muted transition-colors duration-200 hover:border-danger/40 hover:bg-danger-soft hover:text-danger"
          >
            <Trash2 className="w-4 h-4" />
            {t('Remove Image')}
          </button>
        )}
      </div>
      <ConfirmDeleteDialog
        open={isConfirmingRemove}
        title={t('Remove image?')}
        message={t('The image will be removed from this card.')}
        confirmLabel={t('Remove')}
        onConfirm={() => {
          setIsConfirmingRemove(false);
          void updateCharacter({ imageData: '', thumbnailData: '' });
        }}
        onCancel={() => setIsConfirmingRemove(false)}
      />
      <ConfirmDeleteDialog
        open={pendingReplacement !== null}
        title={t('Replace image?')}
        message={t('The current image will be replaced with the one you dropped or pasted.')}
        confirmLabel={t('Replace')}
        onConfirm={() => {
          const file = pendingReplacement;
          setPendingReplacement(null);
          if (file) void handleFileSelect(file);
        }}
        onCancel={() => setPendingReplacement(null)}
      />
    </div>
  );
}

/**
 * CharacterHeader component - Header with character info and actions
 */
interface CharacterHeaderProps {
  onClose: () => void;
  onOpenSettings: () => void;
  onOpenFindReplace: () => void;
  onOpenRevisions: () => void;
  isOpeningRevisions?: boolean;
  isContextOpen: boolean;
  isChatOpen: boolean;
  chatPanelId: string;
  chatTriggerRef: React.Ref<HTMLButtonElement>;
  inert: boolean;
  onToggleContext: () => void;
  onToggleChat: () => void;
  isMobile: boolean;
  agentRunning?: boolean;
  onOpenTarget: (target: AgentToolTarget) => void;
}

type ExportFormat = 'json' | 'png';

function CharacterHeader({
  onClose,
  onOpenSettings, 
  onOpenFindReplace,
  onOpenRevisions,
  isOpeningRevisions = false,
  isContextOpen, 
  isChatOpen, 
  chatPanelId,
  chatTriggerRef,
  inert,
  onToggleContext, 
  onToggleChat,
  isMobile,
  agentRunning = false,
  onOpenTarget,
}: CharacterHeaderProps): React.ReactElement {
  const { t } = useLocale();
  const { currentCharacter, settings } = useCharacterContext();
  const checkBeforeExport = settings?.ui.exportChecklist ?? DEFAULT_EXPORT_CHECKLIST;
  const { saveStatus, isDirty, flushPendingSaves } = useCharacterEditorContext();
  const cardTokens = React.useMemo(
    () => (currentCharacter ? estimateCharacterCardTokens(currentCharacter.data, currentCharacter.name) : null),
    [currentCharacter],
  );
  const [exportCheck, setExportCheck] = useState<{
    format: ExportFormat;
    name: string;
    findings: ExportCheckFinding[];
    decision: EmbeddedBookReplacementDecision;
    updatedAt: string;
  } | null>(null);

  if (!currentCharacter) return <></>;

  const saveLabel =
    saveStatus === 'saving' ? 'Saving…' : saveStatus === 'error' ? 'Save failed' : isDirty ? 'Unsaved' : 'Saved';
  const saveDotClass =
    saveStatus === 'saving'
      ? 'bg-warning animate-pulse'
      : saveStatus === 'error'
        ? 'bg-danger'
        : isDirty
          ? 'bg-warning'
          : 'bg-success';
  const saveTextClass =
    saveStatus === 'error' ? 'text-danger' : saveStatus === 'saving' || isDirty ? 'text-fg-muted' : 'text-fg-subtle';

  const handleExport = async (format: ExportFormat, confirmation?: NonNullable<typeof exportCheck>) => {
    try {
      flushLorebookDraft();
      await flushPendingSaves('local');
      const { card: character, decision, conflicts } = confirmation
        ? { ...(await lorebookAttachmentService.readEmbeddedDecision(confirmation.decision)), decision: confirmation.decision, conflicts: [] }
        : await lorebookAttachmentService.prepareCharacterDecision(currentCharacter.id, { createdAt: currentCharacter.createdAt });
      showLinkedLorebookConflicts(conflicts, t);
      if (confirmation && character.updatedAt !== confirmation.updatedAt) {
        throw new EmbeddedBookDecisionExpired('The character changed. Check it again before exporting.');
      }
      if (!confirmation && checkBeforeExport) {
        const findings = checkCardForExport(character.data.spec, character.data.characterBook, translateDocument);
        if (findings.length > 0) {
          setExportCheck({ format, name: character.name, findings, decision, updatedAt: character.updatedAt });
          return;
        }
      }
      const result = await characterExportService.exportPreparedCard(format, character, decision);
      if (!result.success || !result.blob) throw new Error(result.error || 'Failed to export character.');
      const filename = result.filename || formatDownloadFilename(character.name, `.${format}`, 'character');
      downloadBlob(result.blob, filename);
      if (confirmation) setExportCheck(null);
    } catch (error) {
      if (error instanceof EmbeddedBookDecisionExpired) setExportCheck(null);
      const message = error instanceof Error || error instanceof DOMException
        ? error.message : 'Failed to export character.';
      showEphemeralToast({
        type: 'error', title: t('Export failed'),
        message: t(message),
      });
    }
  };

  return (
    <header inert={inert} data-workspace-chrome className="h-16 flex items-center justify-between px-4 md:px-6 bg-surface/60 backdrop-blur-xl border-b border-border/60 shrink-0">
      <div className="flex items-center gap-3 md:gap-4">
        <button
          onClick={onClose}
          className="p-2 text-fg-muted hover:text-accent hover:bg-accent-soft rounded-xl transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-accent active:scale-95 shrink-0"
          title={t('Back to characters')}
        >
          <ArrowLeft className="w-5 h-5" />
        </button>

        <div className="flex items-center gap-2 md:gap-3 min-w-0">
          {currentCharacter.imageData ? (
            <img
              src={currentCharacter.imageData}
              alt={currentCharacter.name}
              className="w-8 h-8 md:w-10 md:h-10 rounded-lg object-cover border border-border shrink-0"
            />
          ) : (
            <div className="w-8 h-8 md:w-10 md:h-10 rounded-lg bg-hover flex items-center justify-center shrink-0">
              <User className="w-4 h-4 md:w-5 md:h-5 text-fg-muted" />
            </div>
          )}
          <div className="min-w-0">
            <h1 className="font-semibold text-fg text-sm md:text-base truncate">
              {currentCharacter.name}
            </h1>
            <p className="flex items-center gap-2 text-xs">
              <span className="hidden text-fg-muted sm:inline">
                {t('Editing character')}
              </span>
              <span
                role="status"
                aria-live="polite"
                title={
                  saveStatus === 'error'
                    ? t('Saving failed. Edits stay local and will retry on next change.')
                    : saveStatus === 'saving' || isDirty
                      ? t('Saving changes locally…')
                      : t('All changes saved locally')
                }
                className={`inline-flex items-center gap-1 ${saveTextClass}`}
              >
                <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${saveDotClass}`} />
                <span className="hidden sm:inline">{saveLabel}</span>
              </span>
              {cardTokens ? (
                <span
                  className="hidden whitespace-nowrap tabular-nums text-fg-subtle md:inline"
                  title={t('Active: {value1} tokens sent every message (name, description, appearance, personality, scenario, system, post-history, examples). Total: {value2}, adding greetings and lorebook entries.', { value1: cardTokens.active.toLocaleString(), value2: cardTokens.total.toLocaleString() })}
                >
                  <span className="text-accent">{formatTokenEstimate(cardTokens.active)}</span>{' '}{t('active ·')}{' '}
                  {formatTokenEstimate(cardTokens.total)}{' '}{t('total tokens')}
                </span>
              ) : null}
              {agentRunning ? (
                <span
                  role="status"
                  aria-live="polite"
                  title={t('Changes appear when the run finishes. Use Snapshots to roll back.')}
                  className="text-accent animate-pulse sm:ml-2"
                >
                  {t('Agent writing')}
                </span>
              ) : null}
            </p>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-1 md:gap-2">
        {/* Mobile panel toggle buttons */}
        {isMobile && (
          <>
            <button
              onClick={onToggleContext}
              className={`p-2 rounded-lg transition-colors ${
                isContextOpen 
                  ? 'bg-accent text-accent-fg' 
                  : 'text-fg-muted hover:text-accent hover:bg-accent-soft'
              }`}
              title={t('Toggle AI Context Panel')}
            >
              <Sparkles className="w-4 h-4 md:w-5 md:h-5" />
            </button>
            <button
              onClick={onToggleChat}
              ref={chatTriggerRef}
              aria-controls={chatPanelId}
              aria-expanded={isChatOpen}
              className={`p-2 rounded-lg transition-colors ${
                isChatOpen 
                  ? 'bg-accent text-accent-fg' 
                  : 'text-fg-muted hover:text-accent hover:bg-accent-soft'
              }`}
              title={t('Toggle Ask AI Panel')}
            >
              <MessageSquare className="w-4 h-4 md:w-5 md:h-5" />
            </button>
          </>
        )}

        {/* Desktop panel toggle buttons */}
        {!isMobile && (
          <>
            <button
              onClick={onToggleContext}
              className={`hidden lg:flex p-2 rounded-lg transition-colors ${
                isContextOpen 
                  ? 'bg-accent text-accent-fg' 
                  : 'text-fg-muted hover:text-accent hover:bg-accent-soft'
              }`}
              title={isContextOpen ? t('Hide AI Context Panel') : t('Show AI Context Panel')}
            >
              <PanelLeft className="w-4 h-4" />
            </button>
            <button
              onClick={onToggleChat}
              ref={chatTriggerRef}
              aria-controls={chatPanelId}
              aria-expanded={isChatOpen}
              className={`hidden lg:flex p-2 rounded-lg transition-colors ${
                isChatOpen 
                  ? 'bg-accent text-accent-fg' 
                  : 'text-fg-muted hover:text-accent hover:bg-accent-soft'
              }`}
              title={isChatOpen ? t('Hide Ask AI Panel') : t('Show Ask AI Panel')}
            >
              <PanelRight className="w-4 h-4" />
            </button>
          </>
        )}

        <div className="h-6 w-px bg-hover mx-1 hidden sm:block" />

        <button
          onClick={onOpenFindReplace}
          className="flex items-center gap-2 px-2 md:px-3 py-2 text-sm font-medium text-fg-muted hover:bg-accent-soft hover:text-accent rounded-xl transition-colors duration-200"
          title={t('Find & Replace (Ctrl+Shift+F)')}
        >
          <Search className="w-4 h-4" />
          <span className="hidden md:inline">{t('Find')}</span>
        </button>

        <button
          onClick={onOpenRevisions}
          disabled={isOpeningRevisions}
          className="flex items-center gap-2 px-2 md:px-3 py-2 text-sm font-medium text-fg-muted hover:bg-accent-soft hover:text-accent rounded-xl transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-50"
          title={t('Open revisions')}
        >
          <History className="w-4 h-4" />
          <span className="hidden md:inline">{t('Snapshots')}</span>
        </button>

        <button
          onClick={onOpenSettings}
          className="flex items-center gap-2 px-2 md:px-3 py-2 text-sm font-medium text-fg-muted hover:bg-accent-soft hover:text-accent rounded-xl transition-colors duration-200"
          title={t('AI Settings')}
        >
          <Settings className="w-4 h-4" />
          <span className="hidden md:inline">{t('Settings')}</span>
        </button>
        
        {/* Export Dropdown */}
        <ExportDropdown 
          onExportJSON={() => void handleExport('json')}
          onExportPNG={() => void handleExport('png')}
        />
      </div>

      {exportCheck && (
        <ExportChecklistDialog
          characterName={exportCheck.name}
          findings={exportCheck.findings}
          onCancel={() => setExportCheck(null)}
          onExport={() => void handleExport(exportCheck.format, exportCheck)}
          onGoTo={(target) => {
            setExportCheck(null);
            onOpenTarget(target);
          }}
        />
      )}
    </header>
  );
}

/**
 * Export Dropdown component - Combines JSON and PNG export options
 */
interface ExportDropdownProps {
  onExportJSON: () => void;
  onExportPNG: () => void;
}

function ExportDropdown({ onExportJSON, onExportPNG }: ExportDropdownProps): React.ReactElement {
  const { t } = useLocale();
  const [isOpen, setIsOpen] = useState(false);
  const buttonRef = React.useRef<HTMLButtonElement>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);
  const [menuPosition, setMenuPosition] = useState<{ top: number; right: number } | null>(null);

  // Calculate menu position synchronously when opening
  const handleToggle = () => {
    if (!isOpen && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      setMenuPosition({
        top: rect.bottom + 4,
        right: window.innerWidth - rect.right,
      });
    }
    setIsOpen(!isOpen);
  };

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        buttonRef.current && !buttonRef.current.contains(target) &&
        menuRef.current && !menuRef.current.contains(target)
      ) {
        setIsOpen(false);
      }
    };

    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen]);

  const handleExportJSON = () => {
    onExportJSON();
    setIsOpen(false);
  };

  const handleExportPNG = () => {
    onExportPNG();
    setIsOpen(false);
  };

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        onClick={handleToggle}
        className="flex items-center gap-2 px-2 md:px-3 py-2 text-sm font-medium text-fg-muted hover:bg-accent-soft hover:text-accent rounded-xl transition-colors duration-200"
        title={t('Export character')}
      >
        <Download className="w-4 h-4" />
        <span className="hidden md:inline">{t('Export')}</span>
        <ChevronDown className={`w-3 h-3 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
      </button>

      {isOpen && menuPosition && createPortal(
        <div
          ref={menuRef}
          className="fixed w-40 bg-surface rounded-xl border border-border shadow-lg py-1 z-9999"
          style={{ top: menuPosition.top, right: menuPosition.right }}
        >
          <button
            onClick={handleExportJSON}
            className="flex items-center gap-2 w-full px-4 py-2 text-sm text-fg-muted hover:bg-accent-soft hover:text-accent transition-colors"
          >
            <FileJson className="w-4 h-4" />
            <span>{t('Export JSON')}</span>
          </button>
          <button
            onClick={handleExportPNG}
            className="flex items-center gap-2 w-full px-4 py-2 text-sm text-fg-muted hover:bg-accent-soft hover:text-accent transition-colors"
          >
            <ImageIcon className="w-4 h-4" />
            <span>{t('Export PNG')}</span>
          </button>
        </div>,
        document.body
      )}
    </div>
  );
}

/**
 * Backdrop component for mobile panels
 */
interface BackdropProps {
  isOpen: boolean;
  onClick: () => void;
}

function Backdrop({ isOpen, onClick }: BackdropProps): React.ReactElement {
  if (!isOpen) return <></>;
  
  return (
    <div 
      className="fixed inset-0 bg-overlay backdrop-blur-sm z-30 lg:hidden"
      onClick={onClick}
    />
  );
}

const MOBILE_MEDIA_QUERY = '(width < 1024px)';

function getIsMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia(MOBILE_MEDIA_QUERY).matches;
}

interface CharacterWorkspaceProps {
  chatIntent?: ChatWorkspaceIntent;
  onMobileAgentOpenChange?: (open: boolean) => void;
}

function CharacterWorkspaceContent({ chatIntent, onMobileAgentOpenChange }: CharacterWorkspaceProps): React.ReactElement {
  const { t } = useLocale();
  const { currentCharacter } = useCharacterContext();
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  const [isMobile, setIsMobile] = useState(getIsMobileViewport);
  const [isContextOpen, setIsContextOpen] = useState(() => !getIsMobileViewport());
  const [isChatOpen, setIsChatOpen] = useState(() => !getIsMobileViewport());
  const lastMobile = React.useRef(isMobile);

  useEffect(() => {
    const mql = window.matchMedia(MOBILE_MEDIA_QUERY);

    const apply = (mobile: boolean) => {
      if (lastMobile.current === mobile) return;
      lastMobile.current = mobile;

      setIsMobile(mobile);
      setIsContextOpen(!mobile);
      setIsChatOpen(!mobile);
    };

    apply(mql.matches);
    const onChange = (event: MediaQueryListEvent) => apply(event.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  if (!currentCharacter) {
    return (
      <div className="h-dvh w-full flex items-center justify-center">
        <div className="text-center">
          <p className="text-fg-muted">{t('No character selected')}</p>
        </div>
      </div>
    );
  }

  return (
    <CharacterEditorProvider>
      <CharacterWorkspaceInner
        key={currentCharacter.id}
        chatIntent={chatIntent}
        onMobileAgentOpenChange={onMobileAgentOpenChange}
        isSettingsOpen={isSettingsOpen}
        setIsSettingsOpen={setIsSettingsOpen}
        isContextOpen={isContextOpen}
        isChatOpen={isChatOpen}
        setIsContextOpen={setIsContextOpen}
        setIsChatOpen={setIsChatOpen}
        isMobile={isMobile}
      />
    </CharacterEditorProvider>
  );
}

/**
 * Inner workspace component with access to CharacterEditorContext
 */
interface CharacterWorkspaceInnerProps extends CharacterWorkspaceProps {
  isSettingsOpen: boolean;
  setIsSettingsOpen: (open: boolean) => void;
  isContextOpen: boolean;
  isChatOpen: boolean;
  setIsContextOpen: (open: boolean) => void;
  setIsChatOpen: (open: boolean) => void;
  isMobile: boolean;
}

function CharacterWorkspaceInner({
  chatIntent,
  onMobileAgentOpenChange,
  isSettingsOpen,
  setIsSettingsOpen,
  isContextOpen,
  isChatOpen,
  setIsContextOpen,
  setIsChatOpen,
  isMobile,
}: CharacterWorkspaceInnerProps): React.ReactElement {
  const { t } = useLocale();
  const { closeCharacter } = useCharacterContext();
  const closingRef = React.useRef(false);
  const [lorebookFocusEntry, setLorebookFocusEntry] = useState<{ id: number; nonce: number; focusEditor?: boolean } | null>(
    null,
  );
  const [greetingFocus, setGreetingFocus] = useState<{ index: number; nonce: number } | null>(null);
  const findReplace = useFindReplace();
  const { 
    currentCharacter,
    activeSection,
    setActiveSection,
    selectedText,
    contextSectionIds,
    customContextMeta,
    aiConfig,
    agentAiConfig,
    samplerSettings,
    promptSettings,
    isHistoryOpen,
    setIsHistoryOpen,
    openHistory,
    isOpeningHistory,
    handleAIOperation,
    visibleSections,
    updateCharacter,
    lorebookAttachment,
    flushPendingSaves,
    hasFailedSave,
    hasFailedLinkedSync,
    retryLinkedBookSync,
    recoverCharacterSave,
    saveStatus,
    defaultChatPanel,
    requireAgentReview,
    agentKeepEdits,
    agentSkills,
  } = useCharacterEditorContext();

  const [agentMode, setAgentMode] = useChatPanelMode(
    defaultChatPanel,
    currentCharacter?.id ?? null,
  );
  const chatPanelId = React.useId();
  const chatPanelRef = React.useRef<HTMLElement>(null);
  const chatTriggerRef = React.useRef<HTMLButtonElement>(null);
  const activeModeButtonRef = React.useRef<HTMLButtonElement>(null);
  const restoreFocus = React.useRef<'trigger' | 'mode' | null>(null);
  const editorMainRef = React.useRef<HTMLElement>(null);
  const [editorFocusRequest, setEditorFocusRequest] = useState<{ section: CharacterSection } | null>(null);
  const isMobileAgentOpen = isMobile && isChatOpen && agentMode;

  React.useLayoutEffect(() => {
    if (!isMobileAgentOpen) return;
    onMobileAgentOpenChange?.(true);
    return () => onMobileAgentOpenChange?.(false);
  }, [isMobileAgentOpen, onMobileAgentOpenChange]);

  useEffect(() => {
    if (!editorFocusRequest || isChatOpen || activeSection !== editorFocusRequest.section) return;
    const frame = requestAnimationFrame(() => {
      const main = editorMainRef.current;
      const target = main?.querySelector<HTMLElement>('.cm-content')
        ?? main?.querySelector<HTMLElement>('input:not([type="hidden"]), textarea')
        ?? main;
      target?.focus({ preventScroll: true });
      setEditorFocusRequest(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [activeSection, editorFocusRequest, isChatOpen]);

  const closeChat = useCallback(() => {
    restoreFocus.current = 'trigger';
    setIsChatOpen(false);
  }, [setIsChatOpen]);

  React.useLayoutEffect(() => {
    if (!isChatOpen && restoreFocus.current === 'trigger') {
      chatTriggerRef.current?.focus({ preventScroll: true });
    } else if (isChatOpen && restoreFocus.current === 'mode') {
      activeModeButtonRef.current?.focus({ preventScroll: true });
    } else if (isMobileAgentOpen) {
      chatPanelRef.current?.focus({ preventScroll: true });
    }
    restoreFocus.current = null;
  }, [agentMode, isChatOpen, isMobileAgentOpen]);

  useEffect(() => {
    const panel = chatPanelRef.current;
    if (!isMobileAgentOpen || !panel) return;
    const keepFocusInside = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' && event.key !== 'Escape') return;
      if (event.defaultPrevented || isImeComposing(event)) return;
      // Review and confirmation dialogs are portaled above the chat panel.
      const modal = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')]
        .filter((element) => element.getClientRects().length > 0).at(-1) ?? panel;
      if (event.key === 'Escape' && modal === panel) {
        event.preventDefault();
        closeChat();
      }
      if (event.key !== 'Tab') return;

      const tabbable = [...modal.querySelectorAll<HTMLElement>(
        'button, input, textarea, select, a[href], summary, [tabindex]',
      )].filter((element) =>
        element.tabIndex >= 0 && !element.matches(':disabled') &&
        !element.closest('[inert]') && element.getClientRects().length > 0 &&
        getComputedStyle(element).visibility === 'visible',
      );
      const first = tabbable[0];
      const last = tabbable.at(-1);
      const active = document.activeElement;
      if (!modal.contains(active) || active === modal || (event.shiftKey ? active === first : active === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    document.addEventListener('keydown', keepFocusInside);
    return () => document.removeEventListener('keydown', keepFocusInside);
  }, [closeChat, isMobileAgentOpen]);

  const openAgentTarget = useCallback(
    (target: AgentToolTarget) => {
      if (isMobileAgentOpen) {
        setIsChatOpen(false);
        if (target.type !== 'entry') {
          setEditorFocusRequest({
            section: target.type === 'greeting' ? 'alternate_greetings' : target.id as CharacterSection,
          });
        }
      }
      if (target.type === 'field') {
        setActiveSection(target.id as CharacterSection);
      } else if (target.type === 'greeting') {
        setActiveSection('alternate_greetings');
        setGreetingFocus({ index: target.index - 1, nonce: Date.now() });
      } else {
        setActiveSection('lorebook');
        setLorebookFocusEntry({ id: target.id, nonce: Date.now(), focusEditor: isMobileAgentOpen });
      }
    },
    [isMobileAgentOpen, setActiveSection, setIsChatOpen],
  );

  const latestFindReplaceCard = useCallback(async (): Promise<{ character: Character; card: FindReplaceCard } | null> => {
    flushLorebookDraft();
    const character = (await flushPendingSaves()) ?? currentCharacter;
    if (!character) return null;
    return { character, card: { spec: character.data.spec, book: character.data.characterBook } };
  }, [flushPendingSaves, currentCharacter]);

  const loadFindReplaceCard = useCallback(
    async (): Promise<FindReplaceCard | null> => (await latestFindReplaceCard())?.card ?? null,
    [latestFindReplaceCard],
  );

  const saveFindReplaceCard = useCallback(
    (character: Character, card: FindReplaceCard, bodyChanges: FindReplaceBodyChanges) => {
      const spec = card.spec ?? character.data.spec;
      const base = captureEmbeddedDraftBase(character, lorebookAttachment);
      const edit = diffEmbeddedBook(base.book, card.book, bodyChanges);
      return updateCharacter({
        name: spec.name,
        data: { spec, characterBook: card.book, extensions: character.data.extensions },
      }, { ...base, ...(edit && { edits: [edit] }) });
    },
    [lorebookAttachment, updateCharacter],
  );

  const { showReplacedToast } = findReplace;
  const applyFindReplaceResult = useCallback(
    async (before: FindReplaceCard, after: FindReplaceCard, summary: { count: number; places: number }, bodyChanges: FindReplaceBodyChanges): Promise<boolean> => {
      const latest = await latestFindReplaceCard();
      if (!latest || !sameFindReplaceCard(latest.card, before)) return false;
      await characterSnapshotService.createSnapshot(latest.character, 'replace');
      const saved = await saveFindReplaceCard(latest.character, after, bodyChanges);
      const savedCard: FindReplaceCard = { spec: saved.data.spec, book: saved.data.characterBook };

      showReplacedToast(summary, async () => {
        const current = await latestFindReplaceCard();
        if (!current || current.character.id !== saved.id || !sameFindReplaceCard(current.card, savedCard)) {
          showUndoRefusedToast();
          return;
        }
        await saveFindReplaceCard(current.character, before, invertBodyChanges(before.book, bodyChanges));
        showUndoneToast();
      });
      return true;
    },
    [latestFindReplaceCard, saveFindReplaceCard, showReplacedToast],
  );

  const openFindReplaceTarget = useCallback(
    (targetId: string) => {
      const [kind, key] = targetId.split(':');
      if (kind === 'field') openAgentTarget({ type: 'field', id: key });
      else if (kind === 'greeting') openAgentTarget({ type: 'greeting', index: Number(key) + 1 });
      else if (kind === 'entry') openAgentTarget({ type: 'entry', id: Number(key) });
      else setActiveSection('lorebook');
    },
    [openAgentTarget, setActiveSection],
  );

  const [previousSection, setPreviousSection] = useState(activeSection);
  if (previousSection !== activeSection) {
    setPreviousSection(activeSection);
    if (activeSection !== 'lorebook') setLorebookFocusEntry(null);
    if (activeSection !== 'alternate_greetings') setGreetingFocus(null);
  }
  const agentRunning = useAgentActivity('character', currentCharacter?.id);

  const customContextIncluded =
    customContextMeta.enabled && customContextMeta.charLength > 0;
  const customContextCharLength = customContextIncluded
    ? customContextMeta.charLength
    : 0;

  const getAgentSpec = useCallback((): CharacterSpec => {
    return currentCharacter?.data.spec ?? {
      name: '',
      description: '',
      personality: '',
      scenario: '',
      first_mes: '',
      mes_example: '',
      system_prompt: '',
      post_history_instructions: '',
      alternate_greetings: [],
      physical_description: '',
    };
  }, [currentCharacter]);

  const getAgentBook = useCallback((): CharacterBook => {
    return currentCharacter?.data.characterBook
      ?? createEmptyCharacterBook(currentCharacter?.name ?? '');
  }, [currentCharacter]);

  const flushEditor = useCallback(async (mode: 'all' | 'local' = 'all') => {
    flushLorebookDraft();
    await flushPendingSaves(mode);
  }, [flushPendingSaves]);

  const characterId = currentCharacter?.id;
  const workspaceRef = React.useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!characterId) return;
    const unregister = registerChatEditor('character', characterId, flushEditor, () => workspaceRef.current, () => flushEditor('local'));
    return () => {
      unregister();
      void flushEditor().catch(console.error);
    };
  }, [characterId, flushEditor]);

  const acknowledgedChatIntent = React.useRef<ChatWorkspaceIntent | undefined>(undefined);
  useEffect(() => {
    if (!chatIntent || chatIntent.ownerId !== characterId || acknowledgedChatIntent.current === chatIntent) return;
    const openAgent = chatIntent.panel === 'agent';
    if (isChatOpen && agentMode === openAgent) {
      acknowledgedChatIntent.current = chatIntent;
      chatIntent.acknowledge();
      return;
    }
    setAgentMode(openAgent);
    setIsChatOpen(true);
  }, [agentMode, characterId, chatIntent, isChatOpen, setAgentMode, setIsChatOpen]);

  const handleClose = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    try {
      await completeChatEditorHandoff(async () => characterId, (closingId) => {
        if (workspaceRef.current?.dataset.characterWorkspace === closingId) closeCharacter();
      });
    } catch (error) {
      if (error instanceof ChatEditorHandoffSuperseded) return;
      if (error instanceof EmbeddedDraftConflict) {
        setActiveSection('lorebook');
        return;
      }
      console.error('Failed to flush character edits:', error);
    } finally {
      closingRef.current = false;
    }
  }, [characterId, closeCharacter, setActiveSection]);
  const handleSaveRecovery = useCallback((retry: boolean) => {
    flushLorebookDraft();
    void recoverCharacterSave(retry);
  }, [recoverCharacterSave]);

  const chatModeSwitch = (
    <ChatModeSwitch
      mode={agentMode ? 'agent' : 'orion'}
      activeButtonRef={activeModeButtonRef}
      onChange={(mode) => {
        restoreFocus.current = 'mode';
        setAgentMode(mode === 'agent');
      }}
    />
  );

  // If the active section is hidden, switch to the first visible section
  useEffect(() => {
    if (visibleSections.length > 0 && !visibleSections.some(s => s.id === activeSection)) {
      setActiveSection(visibleSections[0].id);
    }
  }, [visibleSections, activeSection, setActiveSection]);

  const {
    width: chatPanelWidth,
    isDragging: isChatResizing,
    onResizePointerDown: onChatResizePointerDown,
  } = usePersistedPanelWidth({
    storageKey: 'charactervault.ui.aiChatPanelWidth',
    enabled: !isMobile,
  });

  const toggleContext = () => setIsContextOpen(!isContextOpen);
  const toggleChat = () => {
    if (isChatOpen) closeChat();
    else setIsChatOpen(true);
  };
  const [toasts, setToasts] = useState<ToastNotification[]>([]);
  const toastTimeoutsRef = React.useRef<number[]>([]);
  const isDesktop = !isMobile;
  const isTightLayout = isDesktop && isContextOpen && isChatOpen;
  const isEdgeToEdgeLayout = isDesktop && (!isContextOpen || !isChatOpen);

  // Close panels when clicking backdrop on mobile
  const closePanels = () => {
    if (isMobile) {
      setIsContextOpen(false);
      if (isChatOpen) closeChat();
    }
  };

  const removeToast = (id: string) => {
    setToasts(prev => prev.filter(toast => toast.id !== id));
  };

  const addToast = (type: ToastNotification['type'], title: string, message: string) => {
    const id = Math.random().toString(36).slice(2);
    setToasts(prev => [...prev, { id, type, title, message }]);
    const timeoutId = window.setTimeout(() => {
      setToasts(prev => prev.filter(toast => toast.id !== id));
      toastTimeoutsRef.current = toastTimeoutsRef.current.filter((entry) => entry !== timeoutId);
    }, 3500);
    toastTimeoutsRef.current.push(timeoutId);
  };

  useEffect(() => {
    return () => {
      toastTimeoutsRef.current.forEach(timeoutId => window.clearTimeout(timeoutId));
      toastTimeoutsRef.current = [];
    };
  }, []);

  useEffect(() => {
    const handleSaveShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        flushLorebookDraft();
        void flushPendingSaves().catch((error: unknown) => {
          if (error instanceof EmbeddedDraftConflict) setActiveSection('lorebook');
          else console.error('Failed to flush character edits:', error);
        });
      }
    };
    document.addEventListener('keydown', handleSaveShortcut);
    return () => document.removeEventListener('keydown', handleSaveShortcut);
  }, [flushPendingSaves, setActiveSection]);

  return (
    <div ref={workspaceRef} className="h-dvh w-full flex flex-col bg-bg overflow-hidden" data-character-workspace={characterId}>
      
      <CharacterHeader
        onClose={() => { void handleClose(); }}
        onOpenSettings={() => setIsSettingsOpen(true)}
        onOpenFindReplace={findReplace.open}
        onOpenRevisions={() => { void openHistory(); }}
        isOpeningRevisions={isOpeningHistory}
        isContextOpen={isContextOpen}
        isChatOpen={isChatOpen}
        chatPanelId={chatPanelId}
        chatTriggerRef={chatTriggerRef}
        inert={isMobileAgentOpen}
        onToggleContext={toggleContext}
        onToggleChat={toggleChat}
        isMobile={isMobile}
        agentRunning={agentRunning}
        onOpenTarget={openAgentTarget}
      />
      
      {/* Mobile Backdrop */}
      <Backdrop 
        isOpen={isMobile && (isContextOpen || isChatOpen)} 
        onClick={closePanels} 
      />
      
      {/* Section Tabs - Full Width */}
      <SectionTabs 
        activeSection={activeSection} 
        onSectionChange={setActiveSection}
        sections={visibleSections}
        inert={isMobileAgentOpen}
      />
      {hasFailedSave && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/40 bg-warning-soft px-4 py-2 text-sm text-warning-soft-fg">
          <p className="flex-1" role="alert">{t('Your character edits are still unsaved.')}</p>
          <button type="button" disabled={saveStatus === 'saving'} className="rounded-lg px-3 py-1.5 hover:bg-hover" onClick={() => handleSaveRecovery(true)}>
            {t('Retry character save')}
          </button>
          <button type="button" disabled={saveStatus === 'saving'} className="rounded-lg px-3 py-1.5 hover:bg-hover" onClick={() => handleSaveRecovery(false)}>
            {t('Discard unsaved character edits')}
          </button>
        </div>
      )}
      {hasFailedLinkedSync && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/40 bg-warning-soft px-4 py-2 text-sm text-warning-soft-fg">
          <p className="flex-1" role="alert">{t('Could not update the linked vault book.')}</p>
          <button type="button" className="rounded-lg px-3 py-1.5 hover:bg-hover" onClick={() => void retryLinkedBookSync()}>
            {t('Retry linked sync')}
          </button>
        </div>
      )}
      
      {/* Main 3-column layout */}
      <div className="flex-1 flex overflow-hidden relative">
        
        {/* Left: AI Context */}
        <aside
          inert={isMobileAgentOpen || (isMobile && !isContextOpen)}
          className={`
            max-lg:fixed max-lg:top-0 max-lg:left-0 max-lg:right-auto max-lg:z-40
            max-lg:h-dvh max-lg:w-80 max-lg:shadow-2xl max-lg:safe-area-bottom
            ${isContextOpen ? 'max-lg:translate-x-0' : 'max-lg:-translate-x-full'}
            ${isContextOpen && !isMobile ? 'lg:w-72 xl:w-80 translate-x-0' : ''}
            ${!isContextOpen && !isMobile ? 'lg:w-0 lg:opacity-0 lg:overflow-hidden' : ''}
            transition-all duration-300 ease-in-out
            bg-bg
            border-r border-border
            flex flex-col
            shrink-0
          `}
        >
          <ContextPanel
            onClose={() => setIsContextOpen(false)}
            isMobile={isMobile}
            agentMode={agentMode}
          />
        </aside>

        {/* Center: editor */}
        <main ref={editorMainRef} tabIndex={-1} inert={isMobileAgentOpen} className="flex-1 flex flex-col min-w-0 relative z-0 overflow-hidden">
          <div className={`flex-1 min-h-0 ${isTightLayout || isEdgeToEdgeLayout ? 'p-0' : 'p-3 md:p-4 lg:p-6 kb-open:p-1'} pb-[max(env(safe-area-inset-bottom),0px)]`}>
            <div className={`h-full w-full bg-surface/60 backdrop-blur-xl
              border border-border/60 shadow-lg overflow-hidden relative flex flex-col
              ${
                isTightLayout
                  ? 'rounded-none p-2 md:p-3 border-l-0 border-r-0'
                  : isEdgeToEdgeLayout
                  ? `rounded-none p-3 md:p-4 ${!isContextOpen ? 'border-l-0' : ''} ${!isChatOpen ? 'border-r-0' : ''}`
                  : 'rounded-2xl p-4 md:p-6 kb-open:p-2'
              }`}
              data-section-editor-container>
              <div className="relative min-h-0 flex-1">
                {activeSection === 'image' ? (
                  <ImageEditor />
                ) : (
                  <SectionEditor
                    section={activeSection}
                    focusEntry={lorebookFocusEntry}
                    focusGreeting={greetingFocus}
                  />
                )}
              </div>
            </div>
          </div>
        </main>

        {/* Right: Ask AI */}
        <aside
          ref={chatPanelRef}
          id={chatPanelId}
          inert={!isChatOpen}
          tabIndex={isMobileAgentOpen ? -1 : undefined}
          role={isMobileAgentOpen ? 'dialog' : undefined}
          aria-modal={isMobileAgentOpen || undefined}
          aria-label={isMobileAgentOpen ? t('Character agent') : undefined}
          className={`
            relative
            max-lg:fixed max-lg:top-0 max-lg:right-0 max-lg:z-40
            max-lg:h-dvh max-lg:shadow-2xl max-lg:safe-area-bottom
            ${agentMode
              ? 'max-lg:inset-x-0 max-lg:w-auto max-lg:max-w-none max-lg:pt-[env(safe-area-inset-top)] max-lg:pl-[env(safe-area-inset-left)] max-lg:pr-[env(safe-area-inset-right)]'
              : 'max-lg:left-auto max-lg:w-80! max-lg:max-w-[85vw]'}
            ${isChatOpen ? 'max-lg:translate-x-0' : 'max-lg:translate-x-full'}
            ${isChatOpen && !isMobile ? 'translate-x-0 border-l border-border' : ''}
            ${!isChatOpen && !isMobile ? 'opacity-0 overflow-hidden' : ''}
            ${isChatResizing ? '' : 'transition-all duration-300 ease-in-out'}
            bg-bg
            flex flex-col
            shrink-0
          `}
          style={
            !isMobile
              ? {
                  width: isChatOpen ? chatPanelWidth : 0,
                }
              : undefined
          }
        >
          {isChatOpen && !isMobile && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('Resize AI chat panel')}
              title={t('Drag to resize')}
              onPointerDown={onChatResizePointerDown}
              className="absolute left-0 top-0 bottom-0 w-1.5 -ml-0.5 z-10 cursor-col-resize group touch-none max-lg:hidden"
            >
              <div className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 bg-transparent group-hover:bg-accent/60 group-active:bg-accent transition-colors" />
            </div>
          )}
          {isChatOpen && (
            <div
              key={currentCharacter?.id ?? ''}
              className="flex h-full min-h-0 w-full flex-col"
            >
              {agentMode ? (
                <CharacterAgentChat
                  aiConfig={agentAiConfig}
                  samplerSettings={samplerSettings}
                  promptSettings={promptSettings}
                  getSpec={getAgentSpec}
                  getBook={getAgentBook}
                  entryIdentityRemaps={currentCharacter?.entryIdentityRemaps}
                  customContextIncluded={customContextIncluded}
                  customContextCharLength={customContextCharLength}
                  headerLeading={chatModeSwitch}
                  onClose={closeChat}
                  onOpenTarget={openAgentTarget}
                  requireReview={requireAgentReview}
                  keepEdits={agentKeepEdits}
                  skills={agentSkills}
                  chatOwnerId={currentCharacter?.id ?? ''}
                />
              ) : (
                <AIChatPanel
                  selectedText={selectedText}
                  contextEntryIds={contextSectionIds}
                  customContextIncluded={customContextIncluded}
                  aiConfig={aiConfig}
                  samplerSettings={samplerSettings}
                  promptSettings={promptSettings}
                  onComplete={(result) => handleAIOperation(result, 'ask', selectedText)}
                  activeSection={activeSection}
                  onClose={closeChat}
                  isMobile={isMobile}
                  headerLeading={chatModeSwitch}
                  chatOwnerType="character"
                  chatOwnerId={currentCharacter?.id ?? ''}
                />
              )}
            </div>
          )}
        </aside>
      </div>

      {/* Settings Panel */}
      <CharacterSettingsPanel 
        isOpen={isSettingsOpen} 
        onClose={() => setIsSettingsOpen(false)} 
      />

      <CharacterHistoryModal
        isOpen={isHistoryOpen}
        onClose={() => setIsHistoryOpen(false)}
        onToast={(type, title, message) => addToast(type, title, message)}
      />

      <FindReplaceModal
        isOpen={findReplace.isOpen}
        onClose={findReplace.close}
        loadCard={loadFindReplaceCard}
        onApply={applyFindReplaceResult}
        onJump={openFindReplaceTarget}
        prefill={findReplace.prefill}
      />

      <ToastContainer toasts={toasts} onRemove={removeToast} />
    </div>
  );
}

/**
 * Main CharacterWorkspace component
 */
export function CharacterWorkspace(props: CharacterWorkspaceProps = {}): React.ReactElement {
  return <CharacterWorkspaceContent {...props} />;
}

export default CharacterWorkspace;
