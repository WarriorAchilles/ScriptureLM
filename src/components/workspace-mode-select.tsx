"use client";

import { useWorkspaceMode } from "./workspace-mode-provider";
import styles from "./workspace-mode-select.module.css";

export function WorkspaceModeSelect({ disabled = false }: { disabled?: boolean }) {
  const { mode, cloudAvailable, setMode } = useWorkspaceMode();
  if (!cloudAvailable) {
    return <span className={styles.field}>Local mode</span>;
  }

  return (
    <label className={styles.field}>
      Workspace mode
      <select
        value={mode}
        onChange={(event) => setMode(event.target.value === "cloud" ? "cloud" : "local")}
        disabled={disabled}
      >
        <option value="local">Local (Ollama)</option>
        <option value="cloud">Cloud (Claude + Bedrock)</option>
      </select>
    </label>
  );
}

export function LocalModelSelect({ disabled = false }: { disabled?: boolean }) {
  const { mode, localModelMenu, localModel, setLocalModel } = useWorkspaceMode();
  if (mode !== "local") return null;

  return (
    <label className={styles.field}>
      Local model
      <select
        value={localModel ?? ""}
        onChange={(event) => setLocalModel(event.target.value)}
        disabled={disabled}
      >
        <option value="">{localModelMenu.defaultModel} (default)</option>
        {localModelMenu.models.map((model) => (
          <option key={model} value={model}>{model}</option>
        ))}
      </select>
    </label>
  );
}
