import { getServerEnv, hasCloudModeConfig } from "@/lib/config";
import type { LlmProvider } from "@/lib/llm/types";
import type { WorkspaceMode } from "./workspace-mode";

export function providerForMode(mode: WorkspaceMode): LlmProvider {
  return mode === "cloud" ? "claude" : "local";
}

export function parseWorkspaceMode(body: unknown):
  | { mode: WorkspaceMode }
  | { error: string; status: number } {
  const input = body as { mode?: unknown; provider?: unknown } | null;
  const env = getServerEnv();
  let mode = input?.mode;
  if (mode === undefined) {
    switch (input?.provider) {
      case undefined: mode = env.workspaceMode; break;
      case "local": mode = "local"; break;
      case "claude": mode = "cloud"; break;
      default: return { error: "`provider` must be local or claude", status: 400 };
    }
  }
  if (mode !== "local" && mode !== "cloud") {
    return { error: "`mode` must be local or cloud", status: 400 };
  }
  if (input?.provider !== undefined && input.provider !== providerForMode(mode)) {
    return { error: "`mode` and `provider` request different backends", status: 400 };
  }
  if (mode === "cloud" && !hasCloudModeConfig(env)) {
    return { error: "Cloud mode requires Claude and Bedrock to be configured on the server.", status: 403 };
  }
  return { mode };
}
