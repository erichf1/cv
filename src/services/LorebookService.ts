/**
 * Standalone lorebook vault operations (CRUD, import into vault).
 */

import { characterDb, toLorebookListItem } from '../db/CharacterDatabase';
import type {
  CharacterBook,
  CreateVaultLorebookInput,
  LorebookListItem,
  UpdateVaultLorebookInput,
  VaultLorebook,
} from '../db/characterTypes';
import { createEmptyCharacterBook } from '../db/characterTypes';
import { downloadBlob } from '../utils/downloadBlob';
import { formatDownloadFilename } from '../utils/downloadFilename';
import { convertToSTLorebook, importLorebook } from './LorebookConverter';

/** Filename stem used as the imported book name. Keeps Windows copy suffixes. */
export function nameFromLorebookFile(fileName: string): string {
  return fileName.replace(/\.json$/i, '').trim();
}

export class LorebookService {
  async listItems(): Promise<LorebookListItem[]> {
    return characterDb.getAllLorebookListItems();
  }

  async get(id: string): Promise<VaultLorebook | undefined> {
    return characterDb.getLorebook(id);
  }

  async create(input: CreateVaultLorebookInput): Promise<VaultLorebook> {
    return characterDb.createLorebook(input);
  }

  async update(id: string, input: UpdateVaultLorebookInput): Promise<VaultLorebook> {
    return characterDb.updateLorebook(id, input);
  }

  async updateBook(id: string, book: CharacterBook, rename = false): Promise<VaultLorebook> {
    const name = rename && book.name?.trim();
    return characterDb.updateLorebook(id, {
      book,
      ...(name && { name }),
      description: book.description,
    });
  }

  async delete(id: string): Promise<void> {
    return characterDb.deleteLorebook(id);
  }

  async duplicate(id: string, newName: string): Promise<VaultLorebook> {
    return characterDb.duplicateLorebook(id, newName);
  }

  async markOpened(id: string): Promise<string> {
    return characterDb.updateLorebookLastOpened(id);
  }

  /**
   * Import ST/CV lorebook JSON into the vault as a new standalone book.
   * Direct imports and older backups retain the file name as the vault label.
   */
  async importFromData(data: unknown, preferredName?: string, source: 'file' | 'backup' = 'file'): Promise<VaultLorebook> {
    const book = importLorebook(data);
    if (!book) {
      throw new Error('Could not recognize the lorebook format');
    }

    const bookName = typeof book.name === 'string' && book.name.trim() ? book.name : undefined;
    const fileName = preferredName?.trim();
    const storedName = source === 'backup' && data && typeof data === 'object' && 'characterVaultName' in data
      ? data.characterVaultName : undefined;
    const backupName = typeof storedName === 'string' && storedName.trim() ? storedName : undefined;
    const name = backupName || fileName || bookName?.trim() || 'Imported Lorebook';
    return characterDb.createLorebook({
      name,
      description: book.description || '',
      book: {
        ...book,
        name: source === 'backup' ? bookName ?? name : name,
        extensions: book.extensions || {},
        entries: book.entries || [],
      },
    });
  }

  async importFromFile(file: File): Promise<VaultLorebook> {
    const text = await file.text();
    let data: unknown;
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      throw new Error('File is not valid JSON');
    }

    return this.importFromData(data, nameFromLorebookFile(file.name));
  }

  /** Build SillyTavern export blob for a vault lorebook. */
  exportToSTBlob(lorebook: VaultLorebook, { includeVaultName = false } = {}): { blob: Blob; filename: string } {
    const book = lorebook.book ?? createEmptyCharacterBook(lorebook.name);
    const exportData = convertToSTLorebook({
      ...book,
      name: book.name || lorebook.name,
      description: book.description ?? lorebook.description ?? '',
    });
    const data = includeVaultName ? { ...exportData, characterVaultName: lorebook.name } : exportData;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const filename = formatDownloadFilename(lorebook.name, '.json', 'lorebook');
    return { blob, filename };
  }

  downloadExport(lorebook: VaultLorebook): void {
    const { blob, filename } = this.exportToSTBlob(lorebook);
    downloadBlob(blob, filename);
  }

  toListItem(lorebook: VaultLorebook): LorebookListItem {
    return toLorebookListItem(lorebook);
  }
}

export const lorebookService = new LorebookService();
