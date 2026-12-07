import React, { useRef, useState } from 'react';
import { AlertCircle, Check, Download, Loader2, Upload } from 'lucide-react';
import {
  buildBackupFilename,
  downloadSettingsBackup,
  parseSettingsBackup,
} from '../../../services/SettingsBackupService';
import { SettingsCard } from '../components/SettingsCard';
import { SettingsToggle } from '../components/SettingsToggle';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import type { SettingsTabProps } from '../types';
import { useLocale } from '../../../i18n';

type SettingsBackup = ReturnType<typeof parseSettingsBackup>;

function describeBackupDate(date: string, language: string): string {
  return Number.isNaN(Date.parse(date))
    ? 'unknown date'
    : new Date(date).toLocaleString(language);
}

export const BackupTab: React.FC<SettingsTabProps> = ({ helpers, addToast }) => {
  const { language, t } = useLocale();
  const [includeKeys, setIncludeKeys] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [pendingBackup, setPendingBackup] = useState<{ backup: SettingsBackup; revision?: number } | null>(null);
  const [restoreDate, setRestoreDate] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const handleExport = async () => {
    setIsExporting(true);
    try {
      const file = await helpers?.exportSettingsBackup?.(includeKeys);
      if (!file) {
        addToast?.('error', t('Resolve the settings save before exporting.'));
        return;
      }
      downloadSettingsBackup(file, buildBackupFilename());
      addToast?.(
        'success',
        includeKeys
          ? t('Settings exported with API keys. Store the file somewhere private.')
          : t('Settings exported without API keys.')
      );
    } catch {
      addToast?.('error', t('Failed to export settings'));
    } finally {
      setIsExporting(false);
    }
  };

  const handleFile = async (file: File) => {
    setIsImporting(true);
    setImportError(null);
    setRestoreDate(null);
    try {
      const backup = parseSettingsBackup(JSON.parse(await file.text()));
      setPendingBackup({ backup, revision: helpers?.readAIResetRevision?.() });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not read that backup file.';
      setImportError(message);
      addToast?.('error', message);
    } finally {
      setIsImporting(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const applyPendingBackup = () => {
    if (!pendingBackup) return;
    const { backup, revision } = pendingBackup;
    setPendingBackup(null);
    helpers?.restoreSettingsBackup?.(backup, revision);
    setRestoreDate(backup.exportedAt);
  };

  return (
    <div className="space-y-5">
      <SettingsCard>
        <h3 className="text-xs font-bold text-fg-muted uppercase tracking-wider mb-2 flex items-center gap-2">
          <Download className="w-4 h-4" />
          {t('Export settings')}
        </h3>
        <p className="text-xs text-fg-muted mb-4 leading-relaxed">
          {t('Downloads AI config, sampler, prompts, studio, favorited studio tags, workspace, and layout preferences as a JSON file.')}
        </p>
        <SettingsToggle
          stacked
          checked={includeKeys}
          onChange={setIncludeKeys}
          label={t('Include API keys')}
          description={t('Off by default. Only turn on to move your own setup between browsers.')}
        />
        {includeKeys && (
          <div
            role="alert"
            className="mt-3 flex gap-2.5 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2.5 text-xs leading-relaxed text-warning-soft-fg"
          >
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <p>
              <span className="font-semibold">{t('This file will contain live API keys.')}</span>{' '}
              {t('Anyone with it can spend your AI quota. Store it somewhere private and never share it publicly.')}
            </p>
          </div>
        )}
        <button
          type="button"
          onClick={() => void handleExport()}
          disabled={isExporting}
          className="mt-4 inline-flex min-h-11 items-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-accent-fg transition-opacity hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isExporting ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Download className="h-4 w-4" />
          )}
          {includeKeys ? t('Export with API keys') : t('Export settings')}
        </button>
      </SettingsCard>

      <SettingsCard>
        <h3 className="text-xs font-bold text-fg-muted uppercase tracking-wider mb-2 flex items-center gap-2">
          <Upload className="w-4 h-4" />
          {t('Import settings')}
        </h3>
        <p className="text-xs text-fg-muted mb-4 leading-relaxed">
          {t('Replaces your current settings with a backup. You will be asked to confirm first. A backup without keys keeps your current keys.')}
        </p>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          aria-label={t('Choose a settings backup file')}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void handleFile(file);
          }}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={isImporting}
          className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-border-strong bg-surface px-4 py-2.5 text-sm font-medium text-fg transition-colors hover:bg-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isImporting ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Upload className="h-4 w-4" />
          )}
          {t('Choose backup file')}
        </button>
        {restoreDate && restoreDate === helpers?.restoredBackupDate && (
          <p className="mt-3 flex items-start gap-2 text-xs leading-relaxed text-success">
            <Check className="h-4 w-4 shrink-0" />
            {t('Restored settings from the backup of {date}.', { date: t(describeBackupDate(restoreDate, language)) })}
          </p>
        )}
        {importError && (
          <p className="mt-3 flex items-start gap-2 text-xs leading-relaxed text-danger">
            <AlertCircle className="h-4 w-4 shrink-0" />
            {t(importError)}
          </p>
        )}
      </SettingsCard>
      <ConfirmDialog
        open={pendingBackup !== null}
        title={t('Restore settings from backup?')}
        message={
          pendingBackup
            ? t('Your current settings will be replaced with the backup from {value1}{value2}. This cannot be undone.', { value1: t(describeBackupDate(pendingBackup.backup.exportedAt, language)), value2: pendingBackup.backup.includeKeys ? t(', including its API keys') : '' })
            : ''
        }
        confirmLabel={t('Restore')}
        variant="danger"
        onConfirm={applyPendingBackup}
        onCancel={() => setPendingBackup(null)}
      />
    </div>
  );
};
