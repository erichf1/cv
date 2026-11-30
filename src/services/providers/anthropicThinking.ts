import type { ReasoningEffort } from '../../db/characterTypes';

type OffMode = 'disabled' | 'between_tools';
export type AnthropicThinkingMode =
  | { type: 'budget'; outputEffort: boolean }
  | { type: 'adaptive'; off?: OffMode; modern: boolean; extraHigh: boolean };

export function getAnthropicThinkingMode(modelId: string): AnthropicThinkingMode | undefined {
  const id = modelId.toLowerCase();
  if (/^claude-3-7-sonnet(?:-|$)/.test(id)) return { type: 'budget', outputEffort: false };
  const version = /^claude-(opus|sonnet|haiku|fable|mythos)-([45])(?:-([0-9])(?=-|$))?(?:-|$)/.exec(id);
  if (!version) return undefined;
  const [, family, major, minor = '0'] = version;

  if (major === '5') {
    let off: OffMode | undefined;
    if (family === 'haiku' || (family === 'opus' && minor === '0')) off = 'disabled';
    if (family === 'sonnet') off = minor === '0' ? 'disabled' : 'between_tools';
    return { type: 'adaptive', off, modern: true, extraHigh: true };
  }
  if (Number(minor) >= 6) {
    return { type: 'adaptive', off: 'disabled', modern: Number(minor) >= 7, extraHigh: Number(minor) >= 7 };
  }
  return { type: 'budget', outputEffort: family === 'opus' && minor === '5' };
}

const thinkingBudgets: Record<ReasoningEffort, number> = {
  minimal: 1024, low: 2048, medium: 4096, high: 8192, xhigh: 16384, max: 32768,
};

export function buildAnthropicThinking(
  mode: AnthropicThinkingMode | undefined,
  enabled: boolean,
  effort: ReasoningEffort,
  maxTokens: number,
) {
  if (!mode) return {};
  const effortLevel = effort === 'minimal' ? 'low' : effort;
  if (mode.type === 'adaptive') {
    if (!enabled && mode.off) return { thinking: { type: mode.off } };
    return {
      thinking: { type: 'adaptive', ...(mode.modern && { display: 'summarized' }) },
      output_config: { effort: effortLevel === 'xhigh' && !mode.extraHigh ? 'high' : effortLevel },
    };
  }
  if (!enabled || maxTokens <= 1024) return {};
  return {
    thinking: { type: 'enabled', budget_tokens: Math.min(thinkingBudgets[effort], maxTokens - 1) },
    ...(mode.outputEffort && {
      output_config: { effort: effortLevel === 'xhigh' || effortLevel === 'max' ? 'high' : effortLevel },
    }),
  };
}
