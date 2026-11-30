import { translate, type Translate } from '../../i18n';
import type { AgentToolEvent } from './types';

/** The notes after the name are written by `noteEntryState` / `noteUnknownFields` in hosts/lorebook/tools.ts. */
function parseOkEntry(
  message: string,
): { id: string; name: string; replaced?: number; noChange?: boolean } | null {
  const match = /^ok #(\d+)\s+(.+?)(?: — (now |no change|warning: |ignored unknown fields: ).*)?$/.exec(message);
  if (!match) return null;
  const replaced = /^(.*) — replaced (\d+)$/.exec(match[2]);
  if (replaced) {
    return { id: match[1], name: replaced[1], replaced: Number(replaced[2]) };
  }
  return { id: match[1], name: match[2], noChange: match[3] === 'no change' };
}

/** A write whose result says it changed nothing (written by hosts/lorebook/tools.ts). */
export function isNoChangeWrite(event: AgentToolEvent): boolean {
  return event.ok && / — no change(?:,| —|$)/.test(event.message);
}

function parseOkField(
  message: string,
): { label: string; tokens?: number; replaced?: number } | null {
  const replaced = /^ok \S+ \((.+)\) — replaced (\d+)(?: \((\d+) tokens\))?$/.exec(
    message,
  );
  if (replaced) {
    return {
      label: replaced[1],
      replaced: Number(replaced[2]),
      tokens: replaced[3] != null ? Number(replaced[3]) : undefined,
    };
  }
  const updated = /^ok \S+ \((.+)\) — (\d+) tokens$/.exec(message);
  if (!updated) return null;
  return { label: updated[1], tokens: Number(updated[2]) };
}

function parseOkGreeting(
  message: string,
): { index: number; total: number; replaced?: number } | null {
  const match = /^ok greeting (\d+)\/(\d+)(?: — replaced (\d+))?$/.exec(message);
  if (!match) return null;
  return {
    index: Number(match[1]),
    total: Number(match[2]),
    replaced: match[3] != null ? Number(match[3]) : undefined,
  };
}

function greetingSlot(t: Translate, index: number, total: number): string {
  return t('greeting {index} of {total}', { index, total });
}

function failedToolLabel(t: Translate, toolName: string): string {
  if (toolName === 'incomplete_action') return t('Incomplete action');
  if (toolName === 'unknown_action') return t('Unknown action');
  return t("Couldn't {tool}", { tool: toolName.replace(/_/g, ' ') });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function failedToolDetail(message: string, toolName: string): string {
  let detail = message.trim();
  detail = detail.replace(/^(error|limit|exists):\s*/i, '');
  detail = detail.replace(new RegExp(`^${escapeRegExp(toolName)}:\\s*`, 'i'), '');
  return detail.trim();
}

const english: Translate = (source, values) => translate('en', source, values);

export function formatToolEvent(event: AgentToolEvent, t: Translate = english): string {
  if (!event.ok) {
    const label = failedToolLabel(t, event.toolName);
    const detail = failedToolDetail(event.message, event.toolName);
    if (!detail || detail === label) return label;
    return `${label}: ${detail}`;
  }

  if (event.toolName === 'replace_in_field') {
    const parsed = parseOkField(event.message);
    if (parsed?.replaced != null) return t('Replaced {count} in {label}', { count: parsed.replaced, label: t(parsed.label) });
  }

  if (event.toolName === 'update_field' || event.toolName === 'append_to_field') {
    const parsed = parseOkField(event.message);
    if (parsed) {
      const verb = event.toolName === 'append_to_field' ? 'Appended to' : 'Updated';
      return parsed.tokens != null
        ? t('{verb} {label} ({tokens} tokens)', { verb: t(verb), label: t(parsed.label), tokens: parsed.tokens })
        : t('{verb} {label}', { verb: t(verb), label: t(parsed.label) });
    }
  }

  if (event.toolName === 'replace_across') {
    const match = /^ok replaced (\d+) in (\d+) place/.exec(event.message);
    if (match) {
      const hits = match[1];
      const places = match[2];
      return t('Replaced {hits} in {places} {unit}', { hits, places, unit: places === '1' ? 'place' : 'places' });
    }
  }

  if (event.toolName === 'update_book_settings') {
    return t(isNoChangeWrite(event) ? 'No change to book settings' : 'Updated book settings');
  }

  if (event.toolName === 'move_greeting') {
    const match = /^ok moved greeting (\d+) → (\d+)/.exec(event.message);
    if (match) return t('Moved greeting {from} to {to}', { from: match[1], to: match[2] });
  }

  if (
    event.toolName === 'add_entry' ||
    event.toolName === 'update_entry' ||
    event.toolName === 'delete_entry' ||
    event.toolName === 'replace_in_entry'
  ) {
    const parsed = parseOkEntry(event.message);
    if (parsed) {
      if (event.toolName === 'replace_in_entry' || parsed.replaced != null) {
        return parsed.replaced != null
          ? t('Replaced {count} in “{name}” (#{id})', { count: parsed.replaced, name: parsed.name, id: parsed.id })
          : t('Replaced in “{name}” (#{id})', { name: parsed.name, id: parsed.id });
      }
      if (parsed.noChange) return t('No change to “{name}” (#{id})', { name: parsed.name, id: parsed.id });
      const verb =
        event.toolName === 'update_entry'
          ? 'Updated'
          : event.toolName === 'delete_entry'
            ? 'Deleted'
            : 'Added';
      return t('{verb} “{name}” (#{id})', { verb: t(verb), name: parsed.name, id: parsed.id });
    }
  }

  if (event.toolName === 'replace_in_greeting') {
    const parsed = parseOkGreeting(event.message);
    if (parsed?.replaced != null) {
      return t('Replaced {count} in {label}', { count: parsed.replaced, label: greetingSlot(t, parsed.index, parsed.total) });
    }
  }

  if (event.toolName === 'add_greeting' || event.toolName === 'update_greeting') {
    const parsed = parseOkGreeting(event.message);
    if (parsed) {
      const verb = event.toolName === 'add_greeting' ? 'Added' : 'Updated';
      return t('{verb} {label}', { verb: t(verb), label: greetingSlot(t, parsed.index, parsed.total) });
    }
  }

  if (event.toolName === 'delete_greeting') {
    const match = /^ok deleted greeting (\d+); (\d+) remaining$/.exec(event.message);
    if (match) {
      const index = Number(match[1]);
      const remaining = match[2];
      return t('Deleted greeting {index} ({remaining} remaining)', { index, remaining });
    }
  }

  return lookupLabel(t, event.toolName, event.message) ?? event.message;
}

function searchLabel(t: Translate, message: string): string {
  const match = /^(\d+) match(?:es)?(?: in \d+ places?)? for (".*")$/.exec(message);
  if (!match) return t('Searched');
  let query: string;
  try {
    query = JSON.parse(match[2]) as string;
  } catch {
    return t('Searched');
  }
  const hits = match[1] === '0' ? t('no matches') : t('{count} {unit}', { count: match[1], unit: match[1] === '1' ? t('match') : t('matches') });
  return t('Searched “{query}” ({hits})', { query, hits });
}

/** Lookup headers are the first line of each tool's result, as kept by `compactToolResultMessage`. */
function lookupLabel(t: Translate, toolName: string, message: string): string | null {
  switch (toolName) {
    case 'list_fields':
      return t('Listed fields');
    case 'read_field': {
      const match = /^\S+ \((.+?)\) — /.exec(message);
      return match ? t('Read {label}', { label: t(match[1]) }) : t('Read a field');
    }
    case 'list_greetings': {
      const match = /^Alternate greetings \((\d+)\)/.exec(message);
      return match ? t('Listed {count} alternate greeting{suffix}', { count: match[1], suffix: match[1] === '1' ? '' : 's' }) : t('Listed alternate greetings');
    }
    case 'read_greeting': {
      const parsed = /^greeting (\d+)\/(\d+)/.exec(message);
      return parsed ? t('Read {label}', { label: greetingSlot(t, Number(parsed[1]), Number(parsed[2])) }) : t('Read a greeting');
    }
    case 'list_entries': {
      const match = /^(\d+)\s/.exec(message);
      return match ? t('Listed {count} {unit}', { count: match[1], unit: t(match[1] === '1' ? 'entry' : 'entries') }) : t('Listed entries');
    }
    case 'read_entry': {
      const match = /^#(\d+)\s+(.+)$/.exec(message);
      return match ? t('Read “{name}” (#{id})', { name: match[2], id: match[1] }) : t('Read an entry');
    }
    case 'search':
      return searchLabel(t, message);
    case 'audit_card':
      return t('Checked the card');
    case 'audit_book':
      return t('Checked the book');
    case 'read_recursion':
      return t('Read the recursion map');
    case 'test_keys':
      return t('Tested keys');
    case 'suggest_names': {
      const match = /^suggest_names: (\d+) /.exec(message);
      return match ? t('Suggested {count} name{suffix}', { count: match[1], suffix: match[1] === '1' ? '' : 's' }) : t('Suggested names');
    }
    case 'suggest_places': {
      const match = /^suggest_places: (\d+) /.exec(message);
      return match ? t('Suggested {count} place{suffix}', { count: match[1], suffix: match[1] === '1' ? '' : 's' }) : t('Suggested places');
    }
    case 'read_skill': {
      const match = /^Skill: (.+)$/.exec(message);
      return match ? t('Used skill “{name}”', { name: match[1].trim() }) : t('Used a skill');
    }
    default:
      return null;
  }
}
