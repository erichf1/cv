/**
 * Global standalone lorebook vault state.
 */

import React, { createContext, type ReactNode } from 'react';
import { useLorebook, type LorebookOperations, type LorebookOpenOptions } from '../hooks/useLorebook';
import type { DeferredLorebookCopy, EmbeddedBookReplacementDecision, VaultBookEdit } from '../services/LorebookAttachmentService';
import type { VaultBookReplacementDecision } from '../services/LorebookSnapshotService';
import type {
  CreateVaultLorebookInput,
  LorebookListItem,
  UpdateVaultLorebookInput,
  VaultLorebook,
} from '../db/characterTypes';

interface LorebookContextValue {
  currentLorebook: VaultLorebook | null;
  pendingReplacement: VaultBookReplacementDecision | null;
  isLorebookOpen: boolean;
  lorebookListItems: LorebookListItem[];
  isLoading: boolean;
  error: Error | null;
  createLorebook: (input: CreateVaultLorebookInput) => Promise<VaultLorebook>;
  createAndOpenLinkedLorebook: (decision: EmbeddedBookReplacementDecision) => Promise<void>;
  openLorebook: (id: string, options?: LorebookOpenOptions) => Promise<void>;
  dismissReplacement: LorebookOperations['dismissReplacement'];
  closeLorebook: () => void;
  deleteLorebook: LorebookOperations['deleteLorebook'];
  updateLorebook: (id: string, input: UpdateVaultLorebookInput, edit?: VaultBookEdit) => Promise<DeferredLorebookCopy>;
  duplicateLorebook: LorebookOperations['duplicateLorebook'];
  refreshLorebooks: () => Promise<void>;
  importLorebookFile: (file: File) => Promise<VaultLorebook>;
  exportLorebook: LorebookOperations['exportLorebook'];
}

const LorebookContext = createContext<LorebookContextValue | null>(null);

export function LorebookProvider({ children }: { children: ReactNode }): React.ReactElement {
  const [result, operations] = useLorebook();

  const value: LorebookContextValue = {
    currentLorebook: result.currentLorebook,
    pendingReplacement: result.pendingReplacement,
    isLorebookOpen: result.currentLorebook !== null,
    lorebookListItems: result.lorebookListItems,
    isLoading: result.isLoading,
    error: result.error,
    createLorebook: operations.createLorebook,
    createAndOpenLinkedLorebook: operations.createAndOpenLinkedLorebook,
    openLorebook: operations.openLorebook,
    dismissReplacement: operations.dismissReplacement,
    closeLorebook: operations.closeLorebook,
    deleteLorebook: operations.deleteLorebook,
    updateLorebook: operations.updateLorebook,
    duplicateLorebook: operations.duplicateLorebook,
    refreshLorebooks: operations.refreshLorebooks,
    importLorebookFile: operations.importLorebookFile,
    exportLorebook: operations.exportLorebook,
  };

  return <LorebookContext.Provider value={value}>{children}</LorebookContext.Provider>;
}

export { LorebookContext };
