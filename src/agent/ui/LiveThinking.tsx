import React from 'react';
import { FoldedText } from '../../components/ai/components/FoldedText';
import { useLocale } from '../../i18n';

export function LiveThinking({ text }: { text: string }): React.ReactElement | null {
  const { t } = useLocale();
  if (!text) return null;

  return (
    <FoldedText label={t('Thinking')} defaultOpen>
      {text}
    </FoldedText>
  );
}
