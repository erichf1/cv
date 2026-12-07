import { translateDocument } from '../i18n/translateDocument';
import type { Translate } from '../i18n/translate';
import { showEphemeralToast } from './ephemeralToast';

export function showLinkedLorebookConflicts(conflicts: readonly string[], t: Translate = translateDocument): void {
  if (!conflicts.length) return;
  showEphemeralToast({
    type: 'info',
    title: t('Linked lorebook sync is pending'),
    message: t('One or more linked characters have different embedded lorebooks. Their edits were preserved.'),
    durationMs: 6000,
  });
}
