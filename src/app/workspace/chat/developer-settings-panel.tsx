"use client";

import type { ChangeEvent } from "react";
import {
  CHAT_DEVELOPER_PRESETS,
  CHAT_MODEL_KEYS,
  DEFAULT_CHAT_DEVELOPER_SETTINGS,
  type ChatDeveloperSettings,
  type ChatModelCapabilitiesByKey,
  type ChatModelKey,
} from "@/lib/chat/developer-settings";
import styles from "./chat.module.css";

export function DeveloperSettingsPanel({
  settings,
  capabilities,
  onChange,
  disabled,
}: {
  settings: ChatDeveloperSettings;
  capabilities?: ChatModelCapabilitiesByKey[ChatModelKey];
  onChange: (settings: ChatDeveloperSettings) => void;
  disabled: boolean;
}) {
  const update = <Key extends keyof ChatDeveloperSettings>(
    key: Key,
    value: ChatDeveloperSettings[Key],
  ) => {
    onChange({ ...settings, [key]: value });
  };
  const activePreset = CHAT_DEVELOPER_PRESETS.find((preset) =>
    Object.entries(preset.settings).every(
      ([key, value]) => settings[key as keyof ChatDeveloperSettings] === value,
    ),
  );

  return (
    <details className={styles.developerSettings}>
      <summary className={styles.developerSettingsSummary}>
        Developer settings
      </summary>
      <div className={styles.developerSettingsBody}>
        <div className={styles.developerSettingsPreset}>
          <label className={styles.developerSettingsField}>
            <span>Preset</span>
            <select
              aria-describedby="developer-settings-preset-description"
              value={activePreset?.id ?? ""}
              disabled={disabled}
              onChange={(event) => {
                const preset = CHAT_DEVELOPER_PRESETS.find(
                  ({ id }) => id === event.target.value,
                );
                if (preset) {
                  onChange(preset.settings);
                }
              }}
            >
              <option value="" disabled>Custom</option>
              {CHAT_DEVELOPER_PRESETS.map(({ id, label }) => (
                <option key={id} value={id}>{label}</option>
              ))}
            </select>
          </label>
          <p
            className={styles.developerSettingsHint}
            id="developer-settings-preset-description"
          >
            {activePreset?.description ?? "Choose a preset to replace your custom settings."}
          </p>
        </div>
        <fieldset className={styles.developerSettingsGroup} disabled={disabled}>
          <legend>Retrieval</legend>
          <NumberField
            id="retrieval-limit"
            label="retrievalLimit"
            value={settings.retrievalLimit}
            min={1}
            max={50}
            step={1}
            onChange={(value) =>
              onChange({
                ...settings,
                retrievalLimit: value,
                minimumUniqueSources: Math.min(
                  settings.minimumUniqueSources,
                  value,
                ),
              })
            }
          />
          <NumberField
            id="max-chunks-per-source"
            label="maxChunksPerSource"
            value={settings.maxChunksPerSource}
            min={1}
            max={50}
            step={1}
            onChange={(value) => update("maxChunksPerSource", value)}
          />
          <NumberField
            id="minimum-unique-sources"
            label="minimumUniqueSources"
            value={settings.minimumUniqueSources}
            min={1}
            max={settings.retrievalLimit}
            step={1}
            onChange={(value) => update("minimumUniqueSources", value)}
          />
          <NullableNumberField
            id="maximum-distance"
            label="maximumDistance"
            value={settings.maximumDistance}
            min={0}
            max={2}
            step={0.01}
            placeholder="No cutoff"
            onChange={(value) => update("maximumDistance", value)}
          />
          <RatioSlider
            id="scripture-ratio"
            label="scriptureRatio"
            value={settings.scriptureRatio}
            onChange={(value) => update("scriptureRatio", value)}
          />
          <CheckboxField
            id="use-history-in-retrieval"
            label="useHistoryInRetrieval"
            checked={settings.useHistoryInRetrieval}
            onChange={(value) => update("useHistoryInRetrieval", value)}
          />
        </fieldset>

        <fieldset className={styles.developerSettingsGroup} disabled={disabled}>
          <legend>Generation</legend>
          {capabilities && (
            <label className={styles.developerSettingsField}>
              <span>Claude model</span>
              <select
                value={settings.model}
                onChange={(event) =>
                  update("model", event.target.value as ChatModelKey)
                }
              >
                {CHAT_MODEL_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {key}
                  </option>
                ))}
              </select>
            </label>
          )}
          <NumberField
            id="max-output-tokens"
            label="maxOutputTokens"
            value={settings.maxOutputTokens}
            min={128}
            max={8192}
            step={128}
            onChange={(value) => update("maxOutputTokens", value)}
          />
          {capabilities?.supportsTemperature !== false ? (
            <NumberField
              id="temperature"
              label="temperature"
              value={settings.temperature}
              min={0}
              max={1}
              step={0.05}
              onChange={(value) => update("temperature", value)}
            />
          ) : (
            <p className={styles.developerSettingsHint}>
              Sampling is managed by this model.
            </p>
          )}
          <NullableNumberField
            id="target-word-count"
            label="targetWordCount"
            value={settings.targetWordCount}
            min={50}
            max={2000}
            step={50}
            placeholder="No target"
            integer
            onChange={(value) => update("targetWordCount", value)}
          />
          <NumberField
            id="history-token-budget"
            label="historyTokenBudget"
            value={settings.historyTokenBudget}
            min={0}
            max={20000}
            step={500}
            onChange={(value) => update("historyTokenBudget", value)}
          />
          <CheckboxField
            id="include-conversation-history"
            label="includeConversationHistory"
            checked={settings.includeConversationHistory}
            onChange={(value) => update("includeConversationHistory", value)}
          />
        </fieldset>

        <div className={styles.developerSettingsActions}>
          <button
            type="button"
            onClick={() => onChange(DEFAULT_CHAT_DEVELOPER_SETTINGS)}
            disabled={disabled}
          >
            Reset defaults
          </button>
          <output aria-live="polite">
            Settings are saved in this browser.
          </output>
        </div>
      </div>
    </details>
  );
}

function NumberField({
  id,
  label,
  value,
  min,
  max,
  step,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}) {
  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const next = Number(event.target.value);
    if (!Number.isFinite(next)) {
      return;
    }
    onChange(Math.min(max, Math.max(min, next)));
  };
  return (
    <label className={styles.developerSettingsField} htmlFor={id}>
      <span>{label}</span>
      <input
        id={id}
        type="number"
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={handleChange}
      />
    </label>
  );
}

function NullableNumberField({
  id,
  label,
  value,
  min,
  max,
  step,
  placeholder,
  integer = false,
  onChange,
}: {
  id: string;
  label: string;
  value: number | null;
  min: number;
  max: number;
  step: number;
  placeholder: string;
  integer?: boolean;
  onChange: (value: number | null) => void;
}) {
  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.value === "") {
      onChange(null);
      return;
    }
    const parsed = Number(event.target.value);
    if (!Number.isFinite(parsed)) {
      return;
    }
    const normalized = Math.min(max, Math.max(min, parsed));
    onChange(integer ? Math.round(normalized) : normalized);
  };
  return (
    <label className={styles.developerSettingsField} htmlFor={id}>
      <span>{label}</span>
      <input
        id={id}
        type="number"
        value={value ?? ""}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        onChange={handleChange}
      />
    </label>
  );
}

function CheckboxField({
  id,
  label,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label
      className={`${styles.developerSettingsField} ${styles.developerSettingsCheckbox}`}
      htmlFor={id}
    >
      <span>{label}</span>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

function RatioSlider({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  onChange: (value: number) => void;
}) {
  const outputId = `${id}-value`;
  return (
    <label
      className={`${styles.developerSettingsField} ${styles.developerSettingsSlider}`}
      htmlFor={id}
    >
      <span className={styles.developerSettingsSliderHeader}>
        <span>{label}</span>
        <output id={outputId} htmlFor={id}>
          {value.toFixed(2)}
        </output>
      </span>
      <input
        id={id}
        type="range"
        value={value}
        min={0}
        max={1}
        step={0.01}
        aria-describedby={outputId}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <span className={styles.developerSettingsSliderScale} aria-hidden="true">
        <span>0</span>
        <span>1</span>
      </span>
    </label>
  );
}
