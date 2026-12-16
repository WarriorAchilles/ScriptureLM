import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { getServerEnv, hasCloudModeConfig } from "@/lib/config";
import { WORKSPACE_MODE_COOKIE } from "@/lib/workspace-mode";
import { WorkspaceModeProvider } from "@/components/workspace-mode-provider";

export default async function WorkspaceLayout({ children }: { children: ReactNode }) {
  const env = getServerEnv();
  const cloudAvailable = hasCloudModeConfig(env);
  const stored = (await cookies()).get(WORKSPACE_MODE_COOKIE)?.value;
  const initialMode = stored === "local" || (stored === "cloud" && cloudAvailable)
    ? stored
    : env.workspaceMode;
  return (
    <WorkspaceModeProvider initialMode={initialMode} cloudAvailable={cloudAvailable}>
      {children}
    </WorkspaceModeProvider>
  );
}
