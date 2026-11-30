import { aiMessages } from './ko.ai';
import { settingsMessages } from './ko.settings';
import { workspaceMessages } from './ko.workspace';

export const ko = {
  ...workspaceMessages,
  ...aiMessages,
  ...settingsMessages,
} satisfies Record<string, string>;
