"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { WORKSPACE_MODE_COOKIE, type WorkspaceMode } from "@/lib/workspace-mode";

type WorkspaceModeState = {
  mode: WorkspaceMode;
  cloudAvailable: boolean;
  setMode: (mode: WorkspaceMode) => void;
};

const WorkspaceModeContext = createContext<WorkspaceModeState | null>(null);

export function WorkspaceModeProvider({
  initialMode,
  cloudAvailable,
  children,
}: {
  initialMode: WorkspaceMode;
  cloudAvailable: boolean;
  children: ReactNode;
}) {
  const [mode, updateMode] = useState(initialMode);
  function setMode(nextMode: WorkspaceMode) {
    if (nextMode === "cloud" && !cloudAvailable) return;
    updateMode(nextMode);
    document.cookie = `${WORKSPACE_MODE_COOKIE}=${nextMode}; Path=/workspace; Max-Age=31536000; SameSite=Lax`;
  }
  return (
    <WorkspaceModeContext.Provider value={{ mode, cloudAvailable, setMode }}>
      {children}
    </WorkspaceModeContext.Provider>
  );
}

export function useWorkspaceMode(): WorkspaceModeState {
  const state = useContext(WorkspaceModeContext);
  if (!state) throw new Error("Workspace mode requires WorkspaceModeProvider.");
  return state;
}
