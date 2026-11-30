/**
 * @fileoverview Sampler settings tab (temperature, top-p, presets, etc.).
 * @module components/settings/tabs/SamplerTab
 */

import React, { useState } from 'react';
import {
  BookOpen,
  Hash,
  Percent,
  Sliders,
  Target,
  Thermometer,
  Wand2,
} from 'lucide-react';
import type { SamplerSettings } from '../../../db/characterTypes';
import {
  CONTEXT_LENGTH_CUSTOM_MIN,
  CONTEXT_LENGTH_MAX,
  CONTEXT_LENGTH_PRESETS,
  DEFAULT_SETTINGS,
  clampContextLength,
} from '../../../db/characterTypes';
import { SettingsCard } from '../components/SettingsCard';
import { SliderControl } from '../components/SliderControl';
import type { SettingsTabProps } from '../types';
import { useLocale } from '../../../i18n';

const PRESET_CONTEXT_VALUES = new Set<number>(CONTEXT_LENGTH_PRESETS.map((p) => p.value));

function applyNamedPreset(
  settings: SamplerSettings,
  presetName: 'creative' | 'balanced' | 'factual'
): SamplerSettings {
  const preset = DEFAULT_SETTINGS.samplerPresets.find((p) =>
    p.id.endsWith(presetName) || p.name.toLowerCase() === presetName
  );
  if (!preset) return settings;
  // Apply sampling knobs only — keep the user's context window.
  const { temperature, topP, maxTokens } = preset.settings;
  return {
    ...settings,
    temperature,
    topP,
    maxTokens,
  };
}

export const SamplerTab: React.FC<SettingsTabProps> = ({ draft, setDraft }) => {
  const { t } = useLocale();
  const settings = draft.sampler;
  // Sticky custom mode so choosing "Custom…" while on a preset value still shows the number input
  const [customMode, setCustomMode] = useState(
    () => !PRESET_CONTEXT_VALUES.has(settings.contextLength)
  );
  const isCustomContext =
    customMode || !PRESET_CONTEXT_VALUES.has(settings.contextLength);
  // Raw text while typing so the field can be emptied and retyped; null shows the saved value.
  const [contextText, setContextText] = useState<string | null>(null);

  const onChange = (next: SamplerSettings) => {
    setDraft((prev) => ({ ...prev, sampler: next }));
  };

  const handlePreset = (preset: 'creative' | 'balanced' | 'factual') => {
    setCustomMode(false);
    onChange(applyNamedPreset(settings, preset));
  };

  const updateSetting = <K extends keyof SamplerSettings>(key: K, value: SamplerSettings[K]) => {
    onChange({ ...settings, [key]: value });
  };

  const handleContextSelect = (raw: string) => {
    if (raw === 'custom') {
      setCustomMode(true);
      // Keep current value if already ≥ custom min; otherwise lift 2K → 4K
      const next = Math.max(CONTEXT_LENGTH_CUSTOM_MIN, settings.contextLength);
      if (next !== settings.contextLength) {
        updateSetting('contextLength', clampContextLength(next));
      }
      return;
    }
    setCustomMode(false);
    updateSetting('contextLength', parseInt(raw, 10));
  };

  const handleCustomContextChange = (raw: string) => {
    setContextText(raw);
    const parsed = parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return;
    setCustomMode(true);
    updateSetting('contextLength', parsed);
  };

  const handleCustomContextBlur = () => {
    setContextText(null);
    const clamped = clampContextLength(
      Math.max(CONTEXT_LENGTH_CUSTOM_MIN, settings.contextLength)
    );
    if (clamped !== settings.contextLength) {
      updateSetting('contextLength', clamped);
    }
  };

  return (
    <div className="space-y-6">
      <SettingsCard>
        <div className="mb-3 flex items-center gap-2">
          <Wand2 className="h-4 w-4 text-fg-muted" />
          <span className="text-sm font-semibold text-fg">
            {t('Quick Presets')}
          </span>
        </div>
        <div className="flex gap-2">
          {(['creative', 'balanced', 'factual'] as const).map((preset) => (
            <button
              key={preset}
              onClick={() => handlePreset(preset)}
              className="flex-1 rounded-lg border border-border bg-bg px-3 py-2 text-sm font-medium text-fg-muted transition-colors hover:border-accent/40 hover:bg-accent-soft hover:text-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
            >
              <span className="capitalize">{t(preset)}</span>
            </button>
          ))}
        </div>
      </SettingsCard>

      <SettingsCard>
        <div className="flex items-center gap-2 mb-4">
          <Sliders className="w-4 h-4 text-fg-muted" />
          <span className="text-sm font-semibold text-fg-muted">
            {t('Primary Samplers')}
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <SliderControl
            id="temperature"
            label={t('Temperature')}
            icon={<Thermometer className="w-4 h-4" />}
            value={settings.temperature}
            min={0}
            max={2}
            step={0.1}
            onChange={(v) => updateSetting('temperature', v)}
            formatValue={(v) => v.toFixed(1)}
          />
          <SliderControl
            id="topP"
            label="Top P"
            icon={<Percent className="w-4 h-4" />}
            value={settings.topP}
            min={0}
            max={1}
            step={0.05}
            onChange={(v) => updateSetting('topP', v)}
            formatValue={(v) => v.toFixed(2)}
          />
        </div>
      </SettingsCard>

      <SettingsCard>
        <div className="flex items-center gap-2 mb-4">
          <Target className="w-4 h-4 text-fg-muted" />
          <span className="text-sm font-semibold text-fg-muted">
            {t('Output & Context')}
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          <SliderControl
            id="maxTokens"
            label={t('Max Tokens')}
            icon={<Hash className="w-4 h-4" />}
            value={settings.maxTokens}
            min={100}
            max={8100}
            step={100}
            onChange={(v) => updateSetting('maxTokens', Math.round(v))}
            formatValue={(v) => Math.round(v).toString()}
          />
          <div className="sm:col-span-2">
            <label className="flex items-center gap-2 text-sm font-medium text-fg-muted mb-2">
              <span className="p-1.5 rounded-md bg-muted text-fg-muted">
                <BookOpen className="w-4 h-4" />
              </span>
              {t('Context Length')}
            </label>
            <select
              value={isCustomContext ? 'custom' : settings.contextLength}
              onChange={(e) => handleContextSelect(e.target.value)}
              className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm font-medium focus:outline-none focus:ring-2 focus:ring-accent/50 transition-all duration-200"
            >
              {CONTEXT_LENGTH_PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>
                  {t('{size} tokens', { size: preset.label.split(" ")[0] })}
                </option>
              ))}
              <option value="custom">{t('Custom…')}</option>
            </select>
            {isCustomContext && (
              <input
                type="number"
                min={CONTEXT_LENGTH_CUSTOM_MIN}
                max={CONTEXT_LENGTH_MAX}
                step={1}
                value={contextText ?? settings.contextLength}
                onChange={(e) => handleCustomContextChange(e.target.value)}
                onBlur={handleCustomContextBlur}
                className="mt-2 w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm font-medium focus:outline-none focus:ring-2 focus:ring-accent/50 transition-all duration-200"
                aria-label={t('Custom context length in tokens')}
              />
            )}
            <p className="mt-2 text-xs text-fg-muted">
              {t('Maximum context window for AI requests')}
              {isCustomContext
                ? t(' (custom: {value1}–{value2} tokens)', { value1: CONTEXT_LENGTH_CUSTOM_MIN.toLocaleString(), value2: CONTEXT_LENGTH_MAX.toLocaleString() })
                : t(' (presets up to 1M, or Custom…)')}
            </p>
          </div>
        </div>
      </SettingsCard>
    </div>
  );
};
