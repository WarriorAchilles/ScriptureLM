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
