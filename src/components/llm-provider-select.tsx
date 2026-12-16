"use client";

import type { LlmProvider } from "@/lib/llm/types";
import styles from "./llm-provider-select.module.css";

export function LlmProviderSelect({
  provider,
  claudeAvailable,
  disabled,
  onChange,
}: {
  provider: LlmProvider;
  claudeAvailable: boolean;
  disabled: boolean;
  onChange: (provider: LlmProvider) => void;
}) {
  if (!claudeAvailable) {
    return <span className={styles.field}>Local model (Ollama)</span>;
  }

  return (
    <label className={styles.field}>
      Model provider
      <select
        value={provider}
        onChange={(event) => onChange(event.target.value === "claude" ? "claude" : "local")}
        disabled={disabled}
      >
        <option value="local">Local (Ollama)</option>
        <option value="claude">Claude API</option>
      </select>
    </label>
  );
}
