import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { getServerEnv, hasCloudModeConfig } from "@/lib/config";
import { LOCAL_MODEL_COOKIE, WORKSPACE_MODE_COOKIE } from "@/lib/workspace-mode";
import { getLocalModelMenu } from "@/lib/llm/ollama-models";
import { WorkspaceModeProvider } from "@/components/workspace-mode-provider";

export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const env = getServerEnv();
  const cloudAvailable = hasCloudModeConfig(env);
  const jar = await cookies();
  const stored = jar.get(WORKSPACE_MODE_COOKIE)?.value;
  const storedModel = jar.get(LOCAL_MODEL_COOKIE)?.value;
  const localModelMenu = getLocalModelMenu();
  const initialMode = stored === "local" || (stored === "cloud" && cloudAvailable)
    ? stored
    : env.workspaceMode;
  return (
    <WorkspaceModeProvider
      initialMode={initialMode}
      cloudAvailable={cloudAvailable}
      localModelMenu={localModelMenu}
      initialLocalModel={storedModel && localModelMenu.models.includes(storedModel) ? storedModel : undefined}
    >
      {children}
    </WorkspaceModeProvider>
  );
}
