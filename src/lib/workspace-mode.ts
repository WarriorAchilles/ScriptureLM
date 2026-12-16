export type WorkspaceMode = "local" | "cloud";

export const WORKSPACE_MODE_COOKIE = "scripturelm-mode";
export const LOCAL_MODEL_COOKIE = "scripturelm-local-model";

export type LocalModelMenu = Readonly<{
  defaultModel: string;
  models: readonly string[];
}>;
