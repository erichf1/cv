import React from 'react';
import { AlertCircle, Check, Loader2 } from 'lucide-react';
import { useLocale } from '../../../i18n';

export const SaveStatus: React.FC<{
  isDirty: boolean;
  isSaving: boolean;
  isEditingText: boolean;
  saveError: string | null;
  lastSavedAt: number | null;
}> = ({ isDirty, isSaving, isEditingText, saveError, lastSavedAt }) => {
  const { t } = useLocale();
  let content: React.ReactNode;
  if (saveError) {
    const [first, ...rest] = saveError.split('\n');
    content = (
      <span className="flex items-start gap-1.5 text-danger" title={saveError.split("\n").map((line) => t(line)).join("\n")}>
        <AlertCircle className="h-4 w-4 shrink-0 mt-px" />
        <span className="min-w-0">
          {t('Not saved:')}{' '}{t(first)}
          {rest.length > 0 && t(' (+{length} more)', { length: rest.length })}
        </span>
      </span>
    );
  } else if (isSaving || (isDirty && !isEditingText)) {
    content = (
      <span className="flex items-center gap-1.5">
        <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
        {t('Saving…')}
      </span>
    );
  } else if (isDirty) {
    content = t('Saves when you leave this field');
  } else if (lastSavedAt !== null) {
    content = (
      <span className="flex items-center gap-1.5">
        <Check className="h-4 w-4 shrink-0 text-success" />
        {t('Saved')}
      </span>
    );
  } else {
    content = t('Changes save automatically');
  }

  return (
    <div role="status" aria-live="polite" className="min-w-0 flex-1 text-xs text-fg-muted">
      {content}
    </div>
  );
};
