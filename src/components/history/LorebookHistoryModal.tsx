/**
 * Snapshot history modal for standalone lorebooks.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Camera, Check, History, LoaderCircle, RotateCcw, Trash2, X } from 'lucide-react';
import type {
  LorebookSnapshot,
  LorebookSnapshotMetadata,
  VaultLorebook,
} from '../../db/characterTypes';
import { useLorebookContext } from '../../context';
import { captureVaultRevision, EmbeddedBookDecisionExpired, validateVaultSource, type VaultBookRevision } from '../../services/LorebookAttachmentService';
import { lorebookSnapshotService } from '../../services/LorebookSnapshotService';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { useLocale } from '../../i18n';

const SOURCE_LABELS: Record<string, string> = {
  open: 'Opened',
  auto: 'Auto',
  manual: 'Manual',
  rollback: 'Rollback',
  replace: 'Find & Replace',
};

function formatWhen(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export function LorebookHistoryModal({
  lorebookId,
  onClose,
  withPreparedVault,
  onToast,
}: {
  lorebookId: string;
  onClose: () => void;
  withPreparedVault: <T>(operation: (book: VaultLorebook) => T | Promise<T>) => Promise<{ value: T } | undefined>;
  onToast: (type: 'success' | 'info' | 'error', title: string, message: string) => void;
}): React.ReactElement {
  const { t } = useLocale();
  const { refreshLorebooks } = useLorebookContext();
  const [items, setItems] = useState<LorebookSnapshotMetadata[]>([]);
  const [selected, setSelected] = useState<LorebookSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<
    | { kind: 'restore' | 'baseline'; snapshot: LorebookSnapshot; vault: VaultBookRevision }
    | { kind: 'delete'; id: string }
    | null
  >(null);

  const reload = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const meta = await lorebookSnapshotService.listMetadata(lorebookId);
      setItems(meta);
    } finally {
      if (!opts?.silent) setLoading(false);
    }
  }, [lorebookId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      try {
        const meta = await lorebookSnapshotService.listMetadata(lorebookId);
        if (!cancelled) setItems(meta);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [lorebookId]);

  useEffect(() => {
    setPendingConfirm(null);
    setSelected(null);
  }, [lorebookId]);

  const handleSelect = async (id: string) => {
    const snap = await lorebookSnapshotService.getById(id);
    setSelected(snap ?? null);
  };

  const captureHistoryAction = async (kind: 'restore' | 'baseline') => {
    if (!selected || (kind === 'baseline' && selected.source !== 'open')) return;
    setBusy(true);
    try {
      const prepared = await withPreparedVault(captureVaultRevision);
      if (prepared) setPendingConfirm({ kind, snapshot: selected, vault: prepared.value });
    } catch (error) {
      onToast('error', t('Could not read lorebook'), error instanceof Error ? t(error.message) : t('Please try again.'));
    } finally {
      setBusy(false);
    }
  };

  const runHistoryAction = async <T,>(decision: { snapshot: LorebookSnapshot; vault: VaultBookRevision },
    operation: (live: VaultLorebook) => Promise<T>,
  ) => {
    setPendingConfirm(null);
    return withPreparedVault(async live => {
      await validateVaultSource(decision.vault, live, true);
      const latest = await lorebookSnapshotService.getById(decision.snapshot.id);
      if (!latest || latest.lorebookId !== live.id || latest.payloadHash !== decision.snapshot.payloadHash) {
        throw new EmbeddedBookDecisionExpired('The selected revision changed. Choose it again.');
      }
      return operation(live);
    });
  };

  const handleConfirmRestore = async () => {
    if (pendingConfirm?.kind !== 'restore') return;
    setBusy(true);
    try {
      const result = await runHistoryAction(pendingConfirm, () => lorebookSnapshotService.restore(pendingConfirm.snapshot.id));
      if (!result) return;
      await refreshLorebooks();
      await reload({ silent: true });
      setSelected(null);
      onToast('success', t('Lorebook restored'), result.value.conflicts.length
        ? t('One or more linked characters have different embedded lorebooks. Their edits were preserved.')
        : t('The lorebook was restored from the selected revision.'));
    } catch (error) {
      onToast('error', t('Restore failed'), error instanceof Error ? t(error.message) : t('The lorebook could not be restored from this revision.'));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    const target = items.find((item) => item.id === id);
    if (target?.source === 'open') return;
    setPendingConfirm({ kind: 'delete', id });
  };

  const handleConfirmDelete = async () => {
    if (pendingConfirm?.kind !== 'delete') return;
    const id = pendingConfirm.id;
    setPendingConfirm(null);
    setBusy(true);
    try {
      await lorebookSnapshotService.delete(id);
      if (selected?.id === id) setSelected(null);
      await reload({ silent: true });
      onToast('success', t('Revision deleted'), t('The selected revision was removed from local history.'));
    } catch {
      onToast('error', t('Delete failed'), t('The revision could not be deleted.'));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmUpdateBaseline = async () => {
    if (pendingConfirm?.kind !== 'baseline') return;
    setBusy(true);
    try {
      const result = await runHistoryAction(pendingConfirm, book =>
        lorebookSnapshotService.overwriteBaseline(book, pendingConfirm.snapshot.id));
      if (!result) return;
      if (result.value === 'updated') {
        onToast('success', t('Baseline updated'), t('The opened baseline was overwritten with the current lorebook.'));
        await reload({ silent: true });
        const snap = await lorebookSnapshotService.getById(pendingConfirm.snapshot.id);
        setSelected(snap ?? null);
      } else {
        onToast('info', t('No new revision'), t('No changes were detected since the opened baseline.'));
      }
    } catch (error) {
      onToast('error', t('Update failed'), error instanceof Error ? t(error.message) : t('The opened baseline could not be overwritten.'));
    } finally {
      setBusy(false);
    }
  };

  const handleManualSnapshot = async () => {
    setBusy(true);
    try {
      const prepared = await withPreparedVault(book => lorebookSnapshotService.createFromLorebook(book, 'manual'));
      if (!prepared) return;
      if (prepared.value) {
        onToast('success', t('Revision saved'), t('A new manual revision was added to local history.'));
        await reload({ silent: true });
      } else {
        onToast('info', t('No new revision'), t('No changes were detected since the latest revision.'));
      }
    } catch (error) {
      onToast('error', t('Save failed'), error instanceof Error ? t(error.message) : t('A manual revision could not be saved.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay/70 p-4 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="lorebook-history-title"
        className="flex max-h-[min(36rem,90dvh)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-accent" />
            <h2 id="lorebook-history-title" className="text-sm font-semibold text-fg">
              {t('Lorebook History')}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleManualSnapshot()}
              disabled={busy}
              className="inline-flex items-center gap-2 rounded-lg bg-accent px-3 py-2 text-sm font-medium text-accent-fg transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />}
              {t('Save snapshot')}
            </button>
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="rounded-lg p-1.5 text-fg-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
              aria-label={t('Close')}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-2">
          <div className="min-h-0 overflow-y-auto border-b border-border md:border-b-0 md:border-r">
            {loading ? (
              <p className="p-4 text-sm text-fg-muted">{t('Loading…')}</p>
            ) : items.length === 0 ? (
              <p className="p-4 text-sm text-fg-muted">{t('No snapshots yet.')}</p>
            ) : (
              <ul className="divide-y divide-border">
                {items.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => void handleSelect(item.id)}
                      className={`flex w-full items-start justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-hover/50 ${
                        selected?.id === item.id ? 'bg-accent-soft' : ''
                      }`}
                    >
                      <div>
                        <p className="text-sm font-medium text-fg">
                          {SOURCE_LABELS[item.source] ?? item.source}
                        </p>
                        <p className="text-xs text-fg-muted">{formatWhen(item.createdAt)}</p>
                      </div>
                      {item.source !== 'open' ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDelete(item.id);
                          }}
                          className="rounded p-1 text-fg-subtle hover:bg-danger-soft hover:text-danger"
                          title={t('Delete snapshot')}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="min-h-0 overflow-y-auto p-4">
            {!selected ? (
              <p className="text-sm text-fg-muted">{t('Select a snapshot to preview and restore.')}</p>
            ) : (
              <div className="space-y-3">
                <div>
                  <p className="text-sm font-semibold text-fg">{selected.payload.name}</p>
                  <p className="text-xs text-fg-muted">
                    {selected.payload.book.entries?.length ?? 0}{' '}{t('entries ·')}{' '}
                    {SOURCE_LABELS[selected.source] ?? selected.source}
                  </p>
                </div>
                {selected.payload.description && (
                  <p className="text-xs text-fg-muted">{selected.payload.description}</p>
                )}
                <ul className="max-h-48 space-y-1 overflow-y-auto rounded-lg border border-border bg-bg p-2 text-xs">
                  {(selected.payload.book.entries ?? []).slice(0, 40).map((entry) => (
                    <li key={entry.id} className="truncate text-fg-muted">
                      {entry.comment || entry.name || t('Entry {id}', { id: entry.id })}
                      {entry.keys?.length ? ` · ${entry.keys.slice(0, 3).join(', ')}` : ''}
                    </li>
                  ))}
                  {(selected.payload.book.entries?.length ?? 0) > 40 && (
                    <li className="text-fg-subtle">{t('…and more')}</li>
                  )}
                </ul>
                <div className="flex flex-col gap-2">
                  {selected.source === 'open' && (
                    <button
                      type="button"
                      onClick={() => void captureHistoryAction('baseline')}
                      disabled={busy}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-warning/40 bg-warning-soft px-3 py-2.5 text-sm font-medium text-warning-soft-fg transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      <Check className="h-4 w-4" />
                      {t('Update baseline')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void captureHistoryAction('restore')}
                    disabled={busy}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-3 py-2.5 text-sm font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    <RotateCcw className="h-4 w-4" />
                    {t('Restore snapshot')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={pendingConfirm?.kind === 'restore'}
        title={t('Restore this snapshot?')}
        message={t('Current lorebook content will be replaced.')}
        confirmLabel={t('Restore')}
        onConfirm={() => void handleConfirmRestore()}
        onCancel={() => setPendingConfirm(null)}
      />
      <ConfirmDialog
        open={pendingConfirm?.kind === 'delete'}
        title={t('Delete this snapshot?')}
        message={t('This revision will be removed from local history.')}
        confirmLabel={t('Delete')}
        variant="danger"
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setPendingConfirm(null)}
      />
      <ConfirmDialog
        open={pendingConfirm?.kind === 'baseline'}
        title={t('Replace the opened baseline?')}
        message={t('Replace the opened baseline with the current lorebook? The original baseline cannot be recovered.')}
        confirmLabel={t('Replace')}
        variant="danger"
        onConfirm={() => void handleConfirmUpdateBaseline()}
        onCancel={() => setPendingConfirm(null)}
      />
    </div>
  );
}
