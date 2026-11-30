import { Languages } from 'lucide-react';
import { useLocale } from '../../../i18n';
import { normalizeCardTargetLanguage, normalizeUILanguage } from '../../../i18n/languages';
import type { SettingsTabProps } from '../types';
import { CardTargetLanguageSelect } from './CardTargetLanguageSelect';
import { SettingsCard } from './SettingsCard';

export function LanguagePreferences({ draft, setDraft }: SettingsTabProps) {
  const { t } = useLocale();

  return (
    <SettingsCard>
      <h3 className="mb-4 flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-fg-muted">
        <Languages className="h-4 w-4" />
        {t('Language preferences')}
      </h3>
      <div className="space-y-3">
        <label className="flex items-center justify-between gap-3 text-sm font-medium text-fg">
          <span>{t('UI Language')}</span>
          <select
            value={draft.uiLanguage}
            onChange={(event) => {
              const uiLanguage = normalizeUILanguage(event.target.value);
              setDraft((current) => ({ ...current, uiLanguage }));
            }}
            className="rounded-lg border border-border-strong bg-bg px-3 py-2 text-sm text-fg focus:outline-none focus:ring-2 focus:ring-accent/50"
          >
            <option value="auto">{t('Auto')}</option>
            <option value="en" lang="en">English</option>
            <option value="ko" lang="ko">한국어</option>
          </select>
        </label>
        <CardTargetLanguageSelect
          value={normalizeCardTargetLanguage(draft.ai.cardTargetLanguage)}
          onChange={(cardTargetLanguage) => setDraft((current) => ({
            ...current,
            ai: { ...current.ai, cardTargetLanguage },
          }))}
        />
        <p className="text-xs text-fg-muted">{t('Language for AI-generated card content.')}</p>
      </div>
    </SettingsCard>
  );
}
