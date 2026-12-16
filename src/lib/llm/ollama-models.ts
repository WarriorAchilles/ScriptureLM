import type { LocalModelMenu } from "@/lib/workspace-mode";

const DEFAULT_OLLAMA_MODEL = "qwen3:4b-instruct";
const DEFAULT_CHAT_MODELS = ["qwen3.5:9b", "gemma4:12b"];

export function defaultOllamaModel(): string {
  return process.env.OLLAMA_MODEL?.trim() || DEFAULT_OLLAMA_MODEL;
}

export function getLocalModelMenu(): LocalModelMenu {
  const defaultModel = defaultOllamaModel();
  const configured = process.env.OLLAMA_CHAT_MODELS?.trim();
  const candidates = configured ? configured.split(",").map((tag) => tag.trim()) : DEFAULT_CHAT_MODELS;
  const models = candidates.filter((tag) =>
    tag !== defaultModel &&
    /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(tag) &&
    !/(?:[:-])cloud$/i.test(tag),
  );
  return { defaultModel, models: [...new Set(models)] };
}
