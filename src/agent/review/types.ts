import type { SettingChange } from '../../components/history/snapshotChanges';
import type { CharacterBook, CharacterSpec, LorebookEntry } from '../../db/characterTypes';
import type { FieldEdit } from '../../utils/objectFieldEdits';
import type { CharacterAgentFieldId } from '../hosts/character/fields';

export interface CharacterReviewPayload {
  originalSpec: CharacterSpec;
  proposedSpec?: CharacterSpec;
  /** Original greeting index for each proposed greeting, or null for an addition. */
  greetingOrigins?: (number | null)[];
  originalBook: CharacterBook;
  proposedBook?: CharacterBook;
}

export interface LorebookReviewPayload {
  originalBook: CharacterBook;
  proposedBook: CharacterBook;
}

export type AgentReviewChange = (
  | { id: string; kind: 'field'; fieldId: CharacterAgentFieldId; label: string; before: string; after: string }
  | { id: string; kind: 'greeting'; index: number; before: string; after: string; added: boolean }
  | { id: string; kind: 'greetings'; before: string[]; after: string[]; requiresApproval?: boolean }
  | { id: string; kind: 'entry-added'; entryId: number; title: string; keys: string[]; content: string; requiresPrimaryKey?: boolean; nameConflict?: boolean }
  | {
      id: string;
      kind: 'entry-updated';
      entryId: number;
      entryIdentity?: string;
      fields: FieldEdit[];
      requiresPrimaryKey?: boolean;
      nameConflict?: boolean;
      title: string;
      beforeContent: string;
      afterContent: string;
      beforeKeys: string[];
      afterKeys: string[];
      settings: SettingChange[];
    }
  | { id: string; kind: 'entry-deleted'; entryId: number; entryIdentity?: string; title: string; content: string }
  | { id: string; kind: 'book-settings'; summary: string[]; fields: FieldEdit[] }
) & { unresolved?: boolean };

export interface ReviewDecision {
  approved: boolean;
  edited?: string;
  editedKeys?: string[];
}

export type ReviewDecisions = Record<string, ReviewDecision>;

export interface AppliedCharacterReview {
  spec?: CharacterSpec;
  book?: CharacterBook;
}

export type { LorebookEntry };
