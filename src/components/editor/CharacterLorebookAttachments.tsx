import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Book, Copy, ExternalLink, Link2, Trash2 } from 'lucide-react';
import type { CharacterBook, LorebookAttachmentIdentity, LorebookListItem, VaultLorebook } from '../../db/characterTypes';
import { lorebookAttachmentIdentity } from '../../db/characterTypes';
import {
  cloneBookForEmbed,
  EmbeddedBookDecisionExpired, vaultListSelectionRevision,
  lorebookAttachmentService,
  runLinkedLorebookTransaction,
  type EmbeddedBookReplacementDecision,
  type EmbeddedDraftBase,
  type ResolvedLorebookAttachment,
} from '../../services/LorebookAttachmentService';
import { useCharacterEditorContext, useLorebookContext } from '../../context';
import { flushLorebookDraft } from './lorebook/draftFlush';
import { FieldInfoTip } from './lorebook/FieldInfoTip';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { showEphemeralToast } from '../../utils/ephemeralToast';
import { ChatEditorHandoffSuperseded, runChatEditorOpen } from '../../utils/chatSessionFlush';
import { showLinkedLorebookConflicts } from '../../utils/linkedLorebookFeedback';
import type { LorebookAttachmentControls } from './lorebook/types';
import { useLocale } from '../../i18n';

const ATTACH_HELP =
  'One library book per character. Saved edits to a synchronized lorebook update the library book and synchronized characters. Open in vault creates a book when needed. If the books differ and their sync history is unknown, the vault opens with an option to replace its book. Choose Replace to copy over this character’s embedded lorebook, or Merge to add entries and unlink the book.';

function formatEntryCount(count: number): string {
  return `${count} entr${count === 1 ? 'y' : 'ies'}`;
}

interface PendingConfirm {
  title: string;
  message: string;
  confirmLabel: string;
  variant: 'danger' | 'default';
  secondaryLabel?: string;
}

type ConfirmChoice = 'confirm' | 'secondary' | 'cancel';
type CopyMode = 'replace' | 'merge';

interface AttachmentApi {
  attached: ResolvedLorebookAttachment | null;
  available: LorebookListItem[];
  lorebookListItems: LorebookListItem[];
  pickerOpen: boolean;
  setPickerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  busy: boolean;
  menuOpen: boolean;
  openMenu: (anchor: HTMLElement) => void;
  closeMenu: () => void;
  handleAttach: (item: LorebookListItem) => void;
  handleDetach: () => void;
  handleOpenInVault: () => void;
  canOpenInVault: boolean;
  handleCopy: (lorebookId: string) => void;
  handleOpen: (lorebookId: string) => void;
}

const AttachmentContext = createContext<AttachmentApi | null>(null);

export function LorebookAttachmentProvider({
  characterId,
  embeddedBook,
  onCopyIntoEmbedded,
  closeSignal,
  onMenuOpen,
  children,
}: LorebookAttachmentControls & {
  closeSignal?: boolean;
  onMenuOpen?: () => void;
  children: React.ReactNode;
}): React.ReactElement {
  const { t } = useLocale();
  const { lorebookListItems, openLorebook, createAndOpenLinkedLorebook, refreshLorebooks } = useLorebookContext();
  const { currentCharacter, flushPendingSaves, clearResolvedLinkedSync, lorebookAttachment } = useCharacterEditorContext();
  const [resolved, setResolved] = useState<ResolvedLorebookAttachment[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [failedOperation, setFailedOperation] = useState<{ title: string; error: string; retry: () => void } | null>(null);
  const confirmResolverRef = useRef<((choice: ConfirmChoice) => void) | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const onMenuOpenRef = useRef(onMenuOpen);
  onMenuOpenRef.current = onMenuOpen;
  const mountedRef = useRef(true);
  const resolveGenRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resolveGenRef.current += 1;
      confirmResolverRef.current?.('cancel');
      confirmResolverRef.current = null;
    };
  }, []);

  const closeMenu = useCallback(() => {
    setMenuOpen(false);
    setMenuPos(null);
    setPickerOpen(false);
  }, []);

  const requestChoice = useCallback((confirm: PendingConfirm): Promise<ConfirmChoice> => {
    if (confirmResolverRef.current) return Promise.resolve('cancel');
    closeMenu();
    setPendingConfirm(confirm);
    return new Promise<ConfirmChoice>((resolve) => {
      confirmResolverRef.current = resolve;
    });
  }, [closeMenu]);

  const requestConfirm = useCallback(
    async (confirm: PendingConfirm): Promise<boolean> => (await requestChoice(confirm)) === 'confirm',
    [requestChoice],
  );

  const resolvePendingConfirm = useCallback((choice: ConfirmChoice) => {
    setPendingConfirm(null);
    confirmResolverRef.current?.(choice);
    confirmResolverRef.current = null;
  }, []);

  const promptCopyIntoEmbedded = useCallback(
    async (lorebook: VaultLorebook, name: string, embedded: CharacterBook | undefined): Promise<CopyMode | null> => {
      const entryCount = lorebook.book.entries?.length ?? 0;
      const existing = embedded?.entries?.length ?? 0;
      if (existing === 0) {
        const ok = await requestConfirm({
          title: `Copy ${formatEntryCount(entryCount)}?`,
          message: embedded
            ? `Replace the embedded lorebook for "${name}" with "${lorebook.name}" and its settings?`
            : `Copy ${formatEntryCount(entryCount)} from "${lorebook.name}" into the embedded lorebook for "${name}"?`,
          confirmLabel: embedded ? 'Replace' : 'Copy',
          variant: 'default',
        });
        return ok ? 'replace' : null;
      }
      const choice = await requestChoice({
        title: `Copy ${formatEntryCount(entryCount)}?`,
        message: `Copy ${formatEntryCount(entryCount)} from "${lorebook.name}" into the embedded lorebook for "${name}"? Replace overwrites the existing entries and settings. Merge adds entries after the ${formatEntryCount(existing)} already here and unlinks the lorebook.`,
        confirmLabel: 'Replace',
        secondaryLabel: 'Merge',
        variant: 'default',
      });
      if (choice === 'confirm') return 'replace';
      if (choice === 'secondary') return 'merge';
      return null;
    },
    [requestChoice, requestConfirm],
  );

  const reload = useCallback(async () => {
    const gen = ++resolveGenRef.current;
    const next = await lorebookAttachmentService.resolve(characterId);
    if (!mountedRef.current || gen !== resolveGenRef.current) return;
    setResolved(next);
  }, [characterId]);

  useEffect(() => {
    void reload().catch(error => console.error('Could not refresh the attached lorebook:', error));
  }, [reload, lorebookAttachment?.lorebookId, lorebookAttachment?.attachmentId, lorebookAttachment?.updatedAt]);

  const attached = resolved[0] ?? null;
  const attachedId = attached?.lorebookId ?? null;

  const available: LorebookListItem[] = useMemo(
    () => lorebookListItems.filter((item) => item.id !== attachedId),
    [lorebookListItems, attachedId],
  );

  const openMenu = useCallback((anchor: HTMLElement) => {
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(320, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    setMenuPos({ top: rect.bottom + 4, left });
    setPickerOpen(false);
    onMenuOpenRef.current?.();
    setMenuOpen(true);
    void reload().catch(error => console.error('Could not refresh the attached lorebook:', error));
  }, [reload]);

  useEffect(() => {
    if (closeSignal) closeMenu();
  }, [closeSignal, closeMenu]);

  useEffect(() => {
    if (!menuOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('[data-lorebook-attach-trigger]')) {
        return;
      }
      closeMenu();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu();
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen, closeMenu]);

  const flushEditorSaves = useCallback(async () => {
    flushLorebookDraft();
    await flushPendingSaves('local');
  }, [flushPendingSaves]);

  const runRetriableOperation = useCallback(async function run<T>(
    title: string, operation: () => Promise<T>, onSuccess?: (result: T) => Promise<void>,
  ): Promise<void> {
    setFailedOperation(null);
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      if (!mountedRef.current || error instanceof ChatEditorHandoffSuperseded) return;
      if (error instanceof EmbeddedBookDecisionExpired) {
        showEphemeralToast({ type: 'error', title: t(title), message: t(error.message) });
        await Promise.allSettled([reload(), refreshLorebooks()]);
      } else {
        setFailedOperation({
          title, error: error instanceof Error ? error.message : 'Please try again.',
          retry: () => {
            setBusy(true);
            void run(title, operation, onSuccess).finally(() => { if (mountedRef.current) setBusy(false); });
          },
        });
      }
      return;
    }
    if (mountedRef.current) await onSuccess?.(result);
  }, [refreshLorebooks, reload, t]);

  const reportCopyError = useCallback((error: unknown) => {
    showEphemeralToast({
      type: 'error',
      title: t('Could not copy lorebook'),
      message: error instanceof Error ? t(error.message) : t('Could not copy the lorebook.'),
    });
  }, [t]);

  const reportLinkedConflicts = useCallback((conflicts: ReadonlySet<string>) => {
    if (!conflicts.size) return;
    showEphemeralToast({
      type: 'info', title: t('Linked lorebook sync is pending'),
      message: t('One or more linked characters have different embedded lorebooks. Their edits were preserved.'),
      durationMs: 6000,
    });
  }, [t]);

  const copyIntoEmbedded = useCallback(
    (selected: LorebookAttachmentIdentity, refreshAttachment = false) =>
      runRetriableOperation('Could not prepare lorebook copy', async () => {
        if (refreshAttachment) await reload();
        await flushEditorSaves();
        return lorebookAttachmentService.prepareLinkedDecision(characterId, selected, selected.lorebookId, currentCharacter?.createdAt);
      }, async ({ name, book, decision, source, conflicts }) => {
        reportLinkedConflicts(conflicts);
        const mode = await promptCopyIntoEmbedded(source, name || t('Untitled'), book);
        if (!mode) return;
        const copy = () => onCopyIntoEmbedded(cloneBookForEmbed(source), mode, decision, book);
        if (mode === 'replace') await runRetriableOperation('Could not copy lorebook', copy);
        else {
          await copy().catch(reportCopyError);
          await Promise.allSettled([reload()]);
        }
      }),
    [characterId, currentCharacter?.createdAt, flushEditorSaves, onCopyIntoEmbedded, promptCopyIntoEmbedded,
      reload, reportCopyError, reportLinkedConflicts, runRetriableOperation, t],
  );

  const handleAttach = useCallback(
    async (item: LorebookListItem) => {
      if (busy || currentCharacter?.id !== characterId) return;
      const lorebookId = item.id;
      const targetRevision = vaultListSelectionRevision(item);
      setBusy(true);
      try {
        await runRetriableOperation('Could not prepare lorebook attachment', async () => {
          await flushEditorSaves();
          return lorebookAttachmentService.prepareLinkedDecision(
            characterId, attached?.attachment ?? null, lorebookId, currentCharacter.createdAt, targetRevision,
          );
        }, async ({ decision, source, linked, conflicts }) => {
          reportLinkedConflicts(conflicts);
          if (decision.attachment && decision.attachment.lorebookId !== lorebookId) {
            const currentName = linked ? `"${linked.name || 'Untitled'}"` : 'the current attachment';
            const replaceOk = await requestConfirm({
              title: 'Replace attached lorebook?',
              message: `Only one lorebook can be attached. Replace ${currentName} with this book?`,
              confirmLabel: 'Replace',
              variant: 'default',
            });
            if (!replaceOk) return;
          }
          if (!mountedRef.current) return;
          await runRetriableOperation('Could not attach lorebook',
            () => lorebookAttachmentService.attach(characterId, lorebookId, decision), async row => {
              const committed = lorebookAttachmentIdentity(row);
              if (!committed || !source) return;
              resolveGenRef.current += 1;
              setResolved([{ lorebookId, attachment: committed, lorebook: source, missing: false }]);
              setPickerOpen(false);
              await copyIntoEmbedded(committed, true);
            });
        });
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [busy, attached, characterId, copyIntoEmbedded, currentCharacter,
      flushEditorSaves, reportLinkedConflicts, requestConfirm, runRetriableOperation],
  );

  const handleDetach = useCallback(async () => {
    const selected = attached?.attachment;
    if (!selected || busy) return;
    setBusy(true);
    let expected: EmbeddedBookReplacementDecision | undefined;
    try {
      await runRetriableOperation('Could not detach lorebook', async () => {
        await flushEditorSaves();
        if (!mountedRef.current) return;
        const conflicts = await runLinkedLorebookTransaction(async () => {
          if (expected) await lorebookAttachmentService.readEmbeddedDecision(expected);
          else ({ decision: expected } = await lorebookAttachmentService.getEmbeddedBookReplacementTarget(
            characterId, selected, undefined, currentCharacter?.createdAt,
          ));
          const prepared = await lorebookAttachmentService.prepareCharacterDecision(characterId, {
            createdAt: expected.createdAt, attachment: selected,
          });
          await lorebookAttachmentService.detach(characterId, prepared.decision);
          return prepared.conflicts;
        });
        showLinkedLorebookConflicts(conflicts, t);
        void clearResolvedLinkedSync().catch(console.error);
        await Promise.allSettled([reload()]);
      });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [attached, busy, characterId, clearResolvedLinkedSync, currentCharacter?.createdAt, flushEditorSaves, reload, runRetriableOperation, t]);

  const pushEmbeddedAndOpen = useCallback(
    async (lorebookId: string) => {
      if (attached?.attachment.lorebookId !== lorebookId) {
        throw new EmbeddedBookDecisionExpired('The lorebook attachment changed. Try again.');
      }
      const selected = attached.attachment;
      let decision: EmbeddedBookReplacementDecision | undefined;
      await runRetriableOperation('Could not open vault lorebook', () => runChatEditorOpen(async request => {
        if (!decision) {
          await flushEditorSaves();
          if (!mountedRef.current) return;
          ({ decision } = await lorebookAttachmentService.getEmbeddedBookReplacementTarget(
            characterId, selected, lorebookId, currentCharacter?.createdAt,
          ));
        }
        if (mountedRef.current) await openLorebook(lorebookId, { linkedDecision: decision, reconcile: true, request });
      }));
    },
    [attached?.attachment, characterId, currentCharacter?.createdAt, flushEditorSaves, openLorebook, runRetriableOperation],
  );

  const handleOpen = useCallback(
    async (lorebookId: string) => {
      if (busy) return;
      setBusy(true);
      try {
        await pushEmbeddedAndOpen(lorebookId);
      } catch (err) {
        console.error('Failed to open lorebook in vault:', err);
        showEphemeralToast({
          type: 'error',
          title: t('Could not open vault lorebook'),
          message: err instanceof Error ? err.message : t('Could not open the vault lorebook.'),
        });
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [busy, pushEmbeddedAndOpen, t],
  );

  const handleOpenInVault = useCallback(async () => {
    if (busy) return;

    if (attached && !attached.missing && attached.lorebookId) {
      setBusy(true);
      try {
        await pushEmbeddedAndOpen(attached.lorebookId);
      } catch (err) {
        console.error('Failed to open lorebook in vault:', err);
        showEphemeralToast({
          type: 'error',
          title: t('Could not open vault lorebook'),
          message: err instanceof Error ? err.message : t('Could not open the vault lorebook.'),
        });
      } finally {
        if (mountedRef.current) setBusy(false);
      }
      return;
    }

    const selection = { createdAt: currentCharacter?.createdAt, attachment: attached?.attachment ?? null };
    setBusy(true);
    try {
      await runRetriableOperation('Could not create vault lorebook', () => runChatEditorOpen(async request => {
        await flushEditorSaves();
        if (!mountedRef.current) return;
        request.assertCurrent();
        const { book, decision } = await lorebookAttachmentService.prepareCharacterDecision(characterId, selection);
        request.assertCurrent();
        if (!mountedRef.current) return;
        const entryCount = book?.entries.length ?? 0;
        if (!entryCount) throw new EmbeddedBookDecisionExpired('The embedded lorebook changed. Review the current book before continuing.');
        const createOk = await requestConfirm({
          title: 'Open in the lorebook vault editor?',
          message: `A vault copy will be created from this character's embedded lorebook (${formatEntryCount(entryCount)}), attached to the character, and opened.`,
          confirmLabel: 'Create and open',
          variant: 'default',
        });
        if (!createOk || !mountedRef.current) return;
        request.assertCurrent();
        return { decision, request };
      }), async (prepared) => {
        if (!prepared?.request.isCurrent()) return;
        const { decision } = prepared;
        let firstAttempt = true;
        await runRetriableOperation('Could not create vault lorebook', () => {
          if (!firstAttempt) return runChatEditorOpen(request => createAndOpenLinkedLorebook(decision, request));
          firstAttempt = false;
          return createAndOpenLinkedLorebook(decision, prepared.request);
        });
      });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [
    busy,
    attached,
    pushEmbeddedAndOpen,
    flushEditorSaves,
    createAndOpenLinkedLorebook,
    characterId,
    currentCharacter?.createdAt,
    requestConfirm,
    runRetriableOperation,
    t,
  ]);

  const handleCopy = useCallback(
    (lorebookId: string) => {
      if (busy) return;
      const selected = attached?.attachment;
      if (!selected || selected.lorebookId !== lorebookId) {
        reportCopyError(new EmbeddedBookDecisionExpired('The lorebook attachment changed. Try again.'));
        return;
      }
      setBusy(true);
      void copyIntoEmbedded(selected).catch(reportCopyError).finally(() => { if (mountedRef.current) setBusy(false); });
    },
    [attached, busy, copyIntoEmbedded, reportCopyError],
  );

  const api = useMemo<AttachmentApi>(
    () => ({
      attached,
      available,
      lorebookListItems,
      pickerOpen,
      setPickerOpen,
      busy,
      menuOpen,
      openMenu,
      closeMenu,
      handleAttach: (item) => void handleAttach(item),
      handleDetach: () => void handleDetach(),
      handleOpenInVault: () => void handleOpenInVault(),
      canOpenInVault:
        Boolean(attached && !attached.missing) || (embeddedBook?.entries?.length ?? 0) > 0,
      handleCopy,
      handleOpen: (id) => void handleOpen(id),
    }),
    [
      attached,
      available,
      lorebookListItems,
      pickerOpen,
      busy,
      menuOpen,
      openMenu,
      closeMenu,
      handleAttach,
      handleDetach,
      handleOpenInVault,
      embeddedBook,
      handleCopy,
      handleOpen,
    ],
  );

  return (
    <AttachmentContext.Provider value={api}>
      {children}
      {menuOpen && menuPos && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={menuRef}
              role="dialog"
              aria-label={t('Attached lorebook')}
              className="fixed z-9999 w-80 max-w-[min(20rem,calc(100vw-1rem))] overflow-hidden rounded-xl border border-border bg-surface shadow-xl"
              style={{ top: menuPos.top, left: menuPos.left }}
            >
              <AttachmentPanel />
            </div>,
            document.body,
          )
        : null}
      <ConfirmDialog
        open={pendingConfirm !== null}
        title={pendingConfirm?.title ?? ''}
        message={pendingConfirm?.message ?? ''}
        confirmLabel={pendingConfirm?.confirmLabel ?? t('Confirm')}
        variant={pendingConfirm?.variant ?? 'default'}
        secondaryLabel={pendingConfirm?.secondaryLabel}
        onConfirm={() => resolvePendingConfirm('confirm')}
        onCancel={() => resolvePendingConfirm('cancel')}
        onSecondary={() => resolvePendingConfirm('secondary')}
      />
      <ConfirmDialog
        open={failedOperation !== null}
        title={t(failedOperation?.title ?? '')}
        message={t(failedOperation?.error ?? '')}
        confirmLabel={t('Retry')}
        cancelLabel={t('Discard')}
        onConfirm={() => failedOperation?.retry()}
        onCancel={() => setFailedOperation(null)}
      />
    </AttachmentContext.Provider>
  );
}

export function LorebookAttachmentButton(): React.ReactElement | null {
  const { t } = useLocale();
  const api = useContext(AttachmentContext);
  if (!api) return null;

  const { attached, menuOpen, openMenu, closeMenu, busy } = api;
  const label = !attached
    ? 'Attach'
    : attached.missing
      ? 'Missing'
      : attached.lorebook?.name || 'Attached';

  return (
    <button
      type="button"
      data-lorebook-attach-trigger=""
      disabled={busy}
      onClick={(event) => {
        if (menuOpen) closeMenu();
        else openMenu(event.currentTarget);
      }}
      className={`inline-flex items-center justify-center gap-0 rounded-lg border p-2 text-xs font-medium transition-colors touch-manipulation disabled:cursor-not-allowed disabled:opacity-40 md:max-w-40 md:gap-1.5 md:px-2.5 md:py-1.5 ${
        menuOpen
          ? 'border-accent bg-accent text-accent-fg'
          : attached?.missing
            ? 'border-danger/40 text-danger hover:bg-danger-soft'
            : 'border-border text-fg-muted hover:bg-hover hover:text-fg'
      }`}
      aria-expanded={menuOpen}
      aria-haspopup="dialog"
      aria-label={attached && !attached.missing ? t('Attached: {label}', { label }) : attached?.missing ? t('Missing lorebook') : t('Attach lorebook')}
      title={attached && !attached.missing ? t('Attached: {label}', { label }) : t('Attached lorebook')}
    >
      <Link2 className="h-3.5 w-3.5 shrink-0" />
      <span className="hidden min-w-0 truncate md:inline">{label}</span>
      {attached && !attached.missing && !menuOpen ? (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden />
      ) : null}
    </button>
  );
}

function AttachmentPanel(): React.ReactElement | null {
  const { t } = useLocale();
  const api = useContext(AttachmentContext);
  if (!api) return null;

  const {
    attached,
    available,
    lorebookListItems,
    pickerOpen,
    setPickerOpen,
    busy,
    handleAttach,
    handleDetach,
    handleOpenInVault,
    canOpenInVault,
    handleCopy,
    handleOpen,
  } = api;

  return (
    <div className="flex flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-1">
          <p className="text-sm font-semibold text-fg">{t('Attached lorebook')}</p>
          <FieldInfoTip text={t(ATTACH_HELP)} label={t('About attached lorebooks')} />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={handleOpenInVault}
            disabled={busy || !canOpenInVault}
            className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40 touch-manipulation"
            title={
              attached && !attached.missing
                ? t('Open the attached vault lorebook')
                : canOpenInVault
                  ? t('Create vault lorebook from embedded book and open it')
                  : t('Add at least one entry before opening in the vault')
            }
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t('Open in vault')}
          </button>
          <button
            type="button"
            onClick={() => setPickerOpen((open) => !open)}
            disabled={busy || available.length === 0}
            className="inline-flex items-center gap-1 rounded-lg border border-border px-2 py-1 text-[11px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40 touch-manipulation"
          >
            <Link2 className="h-3.5 w-3.5" />
            {attached?.lorebookId ? t('Replace') : t('Attach')}
          </button>
        </div>
      </div>

      <div className="space-y-2 p-2">
        {pickerOpen && (
          <div className="max-h-40 overflow-y-auto rounded-lg border border-border bg-bg p-1">
            {available.length === 0 ? (
              <p className="px-2 py-2 text-xs text-fg-muted">
                {lorebookListItems.length === 0
                  ? t('No lorebooks in the vault yet.')
                  : t('No other lorebooks to switch to.')}
              </p>
            ) : (
              available.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleAttach(item)}
                  disabled={busy}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-fg hover:bg-hover disabled:opacity-50"
                >
                  <Book className="h-3.5 w-3.5 shrink-0 text-accent" />
                  <span className="min-w-0 flex-1 truncate font-medium">{item.name}</span>
                  <span className="shrink-0 text-fg-subtle">{formatEntryCount(item.entryCount)}</span>
                </button>
              ))
            )}
          </div>
        )}

        {!attached ? (
          <p className="px-1 py-1 text-xs text-fg-subtle">{t('None attached.')}</p>
        ) : (
          <div className="flex items-center gap-2 rounded-lg border border-border bg-bg px-2.5 py-2">
            <Book
              className={`h-3.5 w-3.5 shrink-0 ${attached.missing ? 'text-danger' : 'text-accent'}`}
            />
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-medium text-fg">
                {attached.missing ? t('Missing lorebook') : attached.lorebook?.name || t('Untitled')}
              </p>
              <p className="text-[11px] text-fg-muted">
                {attached.missing
                  ? t('Book was deleted from the vault')
                  : t('{value1} · vault link', { value1: formatEntryCount(attached.lorebook?.book.entries?.length ?? 0) })}
              </p>
            </div>
            {!attached.missing && attached.lorebook && (
              <>
                <button
                  type="button"
                  onClick={() => handleCopy(attached.lorebookId)}
                  disabled={busy}
                  className="rounded-lg p-1.5 text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50"
                  title={t('Copy into embedded character lorebook (replace or merge)')}
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleOpen(attached.lorebookId)}
                  disabled={busy}
                  className="rounded-lg p-1.5 text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50"
                  title={t('Open the attached vault lorebook')}
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={handleDetach}
              disabled={busy}
              className="rounded-lg p-1.5 text-fg-muted hover:bg-danger-soft hover:text-danger disabled:opacity-50"
              title={t('Detach')}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function DeleteEmbeddedLorebookButton({
  prepare,
  onDelete,
}: {
  prepare: () => Promise<EmbeddedDraftBase | null>;
  onDelete: (decision: EmbeddedDraftBase) => void;
}): React.ReactElement {
  const { t } = useLocale();
  const [isPreparing, setIsPreparing] = useState(false);
  const [decision, setDecision] = useState<EmbeddedDraftBase | null>(null);

  const handleClick = async () => {
    setIsPreparing(true);
    try {
      setDecision(await prepare());
    } finally {
      setIsPreparing(false);
    }
  };

  const handleConfirm = () => {
    if (!decision) return;
    setDecision(null);
    onDelete(decision);
  };

  const entryCount = decision?.book?.entries.length ?? 0;
  const entryClause =
    entryCount > 0
      ? `Delete this lorebook and all ${formatEntryCount(entryCount)}?`
      : 'Delete this lorebook?';
  const linkClause = decision?.attachment
    ? ' This also removes the link to the lorebook vault.'
    : '';

  return (
    <>
      <button
        type="button"
        onClick={() => void handleClick()}
        disabled={isPreparing}
        className="flex w-full items-center justify-center gap-2 rounded-lg border border-danger/30 px-2.5 py-2 text-xs font-medium text-danger transition-colors hover:bg-danger-soft touch-manipulation"
        title={t('Delete the entire lorebook')}
      >
        <Trash2 className="h-3.5 w-3.5" />
        {t('Delete Lorebook')}
      </button>
      <ConfirmDialog
        open={decision !== null}
        title={t('Delete this lorebook?')}
        message={t('{entryClause}{linkClause} This cannot be undone.', { entryClause, linkClause })}
        variant="danger"
        onConfirm={handleConfirm}
        onCancel={() => setDecision(null)}
      />
    </>
  );
}
