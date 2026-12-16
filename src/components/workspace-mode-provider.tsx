"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { LOCAL_MODEL_COOKIE, WORKSPACE_MODE_COOKIE, type LocalModelMenu, type WorkspaceMode } from "@/lib/workspace-mode";

type WorkspaceModeState = {
  mode: WorkspaceMode;
  cloudAvailable: boolean;
  setMode: (mode: WorkspaceMode) => void;
  localModelMenu: LocalModelMenu;
  localModel?: string;
  setLocalModel: (model: string) => void;
};

const WorkspaceModeContext = createContext<WorkspaceModeState | null>(null);

export function WorkspaceModeProvider({
  initialMode,
  cloudAvailable,
  localModelMenu,
  initialLocalModel,
  children,
}: {
  initialMode: WorkspaceMode;
  cloudAvailable: boolean;
  localModelMenu: LocalModelMenu;
  initialLocalModel?: string;
  children: ReactNode;
}) {
  const [mode, updateMode] = useState(initialMode);
  const [selectedLocalModel, updateLocalModel] = useState(initialLocalModel);
  const localModel = selectedLocalModel && localModelMenu.models.includes(selectedLocalModel)
    ? selectedLocalModel
    : undefined;
  function setMode(nextMode: WorkspaceMode) {
    if (nextMode === "cloud" && !cloudAvailable) return;
    updateMode(nextMode);
    document.cookie = `${WORKSPACE_MODE_COOKIE}=${nextMode}; Path=/workspace; Max-Age=31536000; SameSite=Lax`;
  }
  function setLocalModel(nextModel: string) {
    if (nextModel && !localModelMenu.models.includes(nextModel)) return;
    updateLocalModel(nextModel || undefined);
    document.cookie = `${LOCAL_MODEL_COOKIE}=${nextModel}; Path=/workspace; Max-Age=${nextModel ? 31536000 : 0}; SameSite=Lax`;
  }
  return (
    <WorkspaceModeContext.Provider value={{ mode, cloudAvailable, setMode, localModelMenu, localModel, setLocalModel }}>
      {children}
    </WorkspaceModeContext.Provider>
  );
}

export function useWorkspaceMode(): WorkspaceModeState {
  const state = useContext(WorkspaceModeContext);
  if (!state) throw new Error("Workspace mode requires WorkspaceModeProvider.");
  return state;
}
