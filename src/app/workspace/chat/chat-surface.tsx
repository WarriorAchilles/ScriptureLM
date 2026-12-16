"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type FormEvent,
  type HTMLAttributes,
  type KeyboardEvent,
} from "react";
import ReactMarkdown, {
  defaultUrlTransform,
  type UrlTransform,
} from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import type { ChatCitation } from "@/lib/chat/citations";
import {
  collectCitationLabelsFromContentAndRecord,
  injectCitationMarkdownLinks,
} from "@/lib/chat/inject-citation-markdown";
import type { ChatMessageSummary } from "@/lib/chat/thread";
import type { CatalogSourceSummary } from "@/lib/sources/list-catalog";
import {
  catalogPathBreadcrumbTrail,
  parseCatalogPath,
  type ParsedCatalogPath,
} from "@/lib/sources/catalog-folders";
import {
  buildCustomSelectedSourceIds,
  mergeFolderPathKeysOnAdd,
  pruneLooseIdsCoveredByFolders,
  sourceIdCoveredByFolderKeys,
} from "@/lib/sources/custom-scope-selection";
import { listReadySourceIdsInFolder } from "@/lib/sources/scope-folder-model";
import {
  DEFAULT_CHAT_SOURCE_SCOPE,
  type ChatSourceScope,
  type ScopeMode,
} from "@/lib/chat/source-scope";
import {
  DEFAULT_CHAT_DEVELOPER_SETTINGS,
  parseChatDeveloperSettings,
  type ChatDeveloperSettings,
  type ChatModelCapabilitiesByKey,
} from "@/lib/chat/developer-settings";
import { CitationAnchor } from "./citation-anchor";
import { DeveloperSettingsPanel } from "./developer-settings-panel";
import { LocalModelSelect, WorkspaceModeSelect } from "@/components/workspace-mode-select";
import { useWorkspaceMode } from "@/components/workspace-mode-provider";
import { isRepeatedReply } from "@/lib/llm/repeated-output";
import { ScopePicker } from "./scope-picker";
import styles from "./chat.module.css";

type ComposerScopeChip =
  | { kind: "folder"; pathKey: string; label: string }
  | { kind: "source"; sourceId: string; label: string };

/**
 * Client chat surface: message list + composer with streamed assistant replies.
 *
 * Step 13 wires this up to the SSE endpoint at POST /api/chat/messages. The
 * stream emits four event types — `user_message`, `delta`, `done`, `error` —
 * which we parse with a small inline reader (no EventSource: that API is GET-
 * only). Tokens are appended to a single placeholder assistant bubble so the
 * UI updates incrementally as Claude generates.
 *
 * Keyboard behavior (Step 11 §6.5):
 *  - Enter submits the current message; Shift+Enter inserts a newline.
 *  - Focus returns to the textarea after a successful (or failed) send.
 *
 * Abort: navigation away (or Escape — wired in a later step) cancels the in-
 * flight stream via AbortController so we stop reading from the server.
 */
export function ChatSurface({
  initialMessages,
  catalog,
  modelCapabilities,
}: {
  initialMessages: ChatMessageSummary[];
  catalog: readonly CatalogSourceSummary[];
  modelCapabilities: ChatModelCapabilitiesByKey | null;
}) {
  const [messages, setMessages] = useState<ChatMessageSummary[]>(initialMessages);
  const [draft, setDraft] = useState("");
  const { mode: workspaceMode, localModel } = useWorkspaceMode();
  const [isSending, setIsSending] = useState(false);
  const [thinkingMessageId, setThinkingMessageId] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [clearError, setClearError] = useState<string | null>(null);
  const [isClearing, setIsClearing] = useState(false);
  const [scopePickerMode, setScopePickerMode] = useState<ScopeMode>(
    DEFAULT_CHAT_SOURCE_SCOPE.mode,
  );
  const [customSelection, setCustomSelection] = useState<{
    folderPathKeys: string[];
    looseSourceIds: string[];
  }>({ folderPathKeys: [], looseSourceIds: [] });

  const readyCatalog = useMemo(
    () => catalog.filter((source) => source.status === "READY"),
    [catalog],
  );

  const scope: ChatSourceScope = useMemo(() => {
    if (scopePickerMode !== "custom") {
      return { mode: scopePickerMode };
    }
    return {
      mode: "custom",
      selectedSourceIds: buildCustomSelectedSourceIds(
        readyCatalog,
        customSelection.folderPathKeys,
        customSelection.looseSourceIds,
      ),
    };
  }, [scopePickerMode, readyCatalog, customSelection]);
  const [developerSettings, setDeveloperSettings] =
    useState<ChatDeveloperSettings>(DEFAULT_CHAT_DEVELOPER_SETTINGS);
  const [developerSettingsHydrated, setDeveloperSettingsHydrated] =
    useState(false);

  // `custom` mode requires at least one selected source per source-scope.ts
  // validation rules; surface the block in the UI rather than silently
  // defaulting to `all` so the user explicitly sees what's expected.
  const customScopeInvalid =
    scope.mode === "custom" &&
    (scope.selectedSourceIds === undefined ||
      scope.selectedSourceIds.length === 0);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const activeStreamRef = useRef<AbortController | null>(null);

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  useEffect(() => {
    return () => {
      activeStreamRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(
        "scripturelm.chat.developerSettings",
      );
      if (stored) {
        const parsed = parseChatDeveloperSettings(JSON.parse(stored));
        if (parsed.ok) {
          setDeveloperSettings(parsed.value);
        }
      }
    } catch {
      // A malformed/blocked localStorage value should never prevent chat use.
    } finally {
      setDeveloperSettingsHydrated(true);
    }
  }, []);

  useEffect(() => {
    if (!developerSettingsHydrated) {
      return;
    }
    try {
      window.localStorage.setItem(
        "scripturelm.chat.developerSettings",
        JSON.stringify(developerSettings),
      );
    } catch {
      // Storage may be disabled; settings still work for the current page.
    }
  }, [developerSettings, developerSettingsHydrated]);

  const submit = useCallback(async () => {
    const content = draft.trim();
    if (!content || isSending || customScopeInvalid) {
      return;
    }

    const optimisticUserId = `optimistic-user-${Date.now()}`;
    const optimisticAssistantId = `optimistic-assistant-${Date.now()}`;
    const optimisticUserMessage: ChatMessageSummary = {
      id: optimisticUserId,
      role: "user",
      content,
      createdAt: new Date().toISOString(),
    };
    const optimisticAssistantMessage: ChatMessageSummary = {
      id: optimisticAssistantId,
      role: "assistant",
      content: "",
      createdAt: new Date().toISOString(),
    };

    setIsSending(true);
    setThinkingMessageId(optimisticAssistantId);
    setSendError(null);
    setDraft("");
    setMessages((previous) => [
      ...previous,
      optimisticUserMessage,
      optimisticAssistantMessage,
    ]);

    const controller = new AbortController();
    activeStreamRef.current = controller;

    try {
      const response = await fetch("/api/chat/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        // Step 14 #7: every chat request carries the serialized scope so the
        // server can expand presets → retrieval args and reject bogus ids.
        body: JSON.stringify({
          message: content,
          sourceScope: scope,
          developerSettings,
          mode: workspaceMode,
          ...(workspaceMode === "local" && localModel ? { localModel } : {}),
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(body.error ?? `Request failed (${response.status})`);
      }

      const isStream = (response.headers.get("Content-Type") ?? "").includes(
        "text/event-stream",
      );
      if (!isStream || !response.body) {
        throw new Error("Server did not return a streaming response");
      }

      await consumeChatStream(response.body, {
        onUserMessage: (persistedUserMessage) => {
          setMessages((previous) =>
            previous.map((message) =>
              message.id === optimisticUserId ? persistedUserMessage : message,
            ),
          );
        },
        onDelta: (text, phase) => {
          if (phase !== "context" && text.trim()) {
            setThinkingMessageId(null);
          }
          setMessages((previous) =>
            previous.map((message) =>
              message.id === optimisticAssistantId
                ? { ...message, content: message.content + text }
                : message,
            ),
          );
        },
        onDone: (persistedAssistantMessage) => {
          setThinkingMessageId(null);
          setMessages((previous) =>
            previous.map((message) =>
              message.id === optimisticAssistantId
                ? persistedAssistantMessage
                : message,
            ),
          );
        },
        onError: (message) => {
          throw new Error(message);
        },
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        // Quiet abort: user navigated away or cancelled. Leave whatever was
        // already streamed in place rather than rolling back, since those
        // tokens correspond to a real (now closed) server response.
      } else {
        setMessages((previous) =>
          previous.filter(
            (message) =>
              message.id !== optimisticUserId &&
              message.id !== optimisticAssistantId,
          ),
        );
        setDraft(content);
        setSendError(
          error instanceof Error ? error.message : "Failed to send message",
        );
      }
    } finally {
      activeStreamRef.current = null;
      setThinkingMessageId(null);
      setIsSending(false);
      textareaRef.current?.focus();
    }
  }, [draft, isSending, scope, developerSettings, customScopeInvalid, workspaceMode, localModel]);

  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void submit();
    },
    [submit],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault();
        void submit();
      }
    },
    [submit],
  );

  const customComposerChips = useMemo((): ComposerScopeChip[] => {
    if (scope.mode !== "custom") {
      return [];
    }
    const folderChips: ComposerScopeChip[] = customSelection.folderPathKeys.map(
      (pathKey) => ({
        kind: "folder" as const,
        pathKey,
        label: catalogPathBreadcrumbTrail(parseCatalogPath(pathKey))
          .map((segment) => segment.label)
          .join(" · "),
      }),
    );
    const looseChips: ComposerScopeChip[] = customSelection.looseSourceIds.map(
      (sourceId) => {
        const match = catalog.find((source) => source.id === sourceId);
        return {
          kind: "source" as const,
          sourceId,
          label: match?.title ?? "Unknown source",
        };
      },
    );
    return [...folderChips, ...looseChips];
  }, [scope.mode, customSelection.folderPathKeys, customSelection.looseSourceIds, catalog]);

  const handleAddCustomFolder = useCallback(
    (path: ParsedCatalogPath) => {
      if (listReadySourceIdsInFolder(readyCatalog, path).length === 0) {
        return;
      }
      setCustomSelection((previous) => {
        const nextFolders = mergeFolderPathKeysOnAdd(previous.folderPathKeys, path);
        const nextLoose = pruneLooseIdsCoveredByFolders(
          readyCatalog,
          nextFolders,
          previous.looseSourceIds,
        );
        return { folderPathKeys: nextFolders, looseSourceIds: nextLoose };
      });
    },
    [readyCatalog],
  );

  const handleToggleCustomLooseSource = useCallback(
    (sourceId: string) => {
      setCustomSelection((previous) => {
        if (
          sourceIdCoveredByFolderKeys(readyCatalog, previous.folderPathKeys, sourceId)
        ) {
          return previous;
        }
        const nextLoose = new Set(previous.looseSourceIds);
        if (nextLoose.has(sourceId)) {
          nextLoose.delete(sourceId);
        } else {
          nextLoose.add(sourceId);
        }
        return { ...previous, looseSourceIds: Array.from(nextLoose) };
      });
    },
    [readyCatalog],
  );

  const handleClearCustomSelection = useCallback(() => {
    setCustomSelection({ folderPathKeys: [], looseSourceIds: [] });
  }, []);

  const removeCustomFolderChip = useCallback((pathKey: string) => {
    setCustomSelection((previous) => ({
      ...previous,
      folderPathKeys: previous.folderPathKeys.filter((key) => key !== pathKey),
    }));
  }, []);

  const removeLooseCustomSourceChip = useCallback((sourceId: string) => {
    setCustomSelection((previous) => ({
      ...previous,
      looseSourceIds: previous.looseSourceIds.filter((id) => id !== sourceId),
    }));
  }, []);

  const clearHistory = useCallback(async () => {
    if (messages.length === 0 || isClearing) {
      return;
    }
    const confirmed = window.confirm(
      "Clear all messages in this chat? This cannot be undone.",
    );
    if (!confirmed) {
      return;
    }

    activeStreamRef.current?.abort();
    setIsClearing(true);
    setClearError(null);
    try {
      const response = await fetch("/api/chat/messages", { method: "DELETE" });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!response.ok) {
        throw new Error(body.error ?? `Request failed (${response.status})`);
      }
      setMessages([]);
      setSendError(null);
    } catch (error) {
      setClearError(
        error instanceof Error ? error.message : "Failed to clear history",
      );
    } finally {
      setIsClearing(false);
      textareaRef.current?.focus();
    }
  }, [messages.length, isClearing]);

  return (
    <section className={styles.surface} aria-label="Chat conversation">
      <div className={styles.surfaceLayout}>
        <aside className={styles.scopeSidebar}>
          <ScopePicker
            scope={scope}
            onScopeModeChange={setScopePickerMode}
            customFolderPathKeys={customSelection.folderPathKeys}
            customLooseSourceIds={customSelection.looseSourceIds}
            onAddCustomFolder={handleAddCustomFolder}
            onToggleCustomLooseSource={handleToggleCustomLooseSource}
            onClearCustomSelection={handleClearCustomSelection}
            catalog={catalog}
            disabled={isSending}
          />
        </aside>

        <div className={styles.mainChat}>
          <div className={styles.chatToolbar}>
            <WorkspaceModeSelect disabled={isSending} />
            <LocalModelSelect disabled={isSending} />
            <DeveloperSettingsPanel
              settings={developerSettings}
              capabilities={workspaceMode === "cloud" ? modelCapabilities?.[developerSettings.model] : undefined}
              onChange={setDeveloperSettings}
              disabled={isSending}
            />
            <button
              type="button"
              className={styles.clearHistoryButton}
              onClick={() => void clearHistory()}
              disabled={messages.length === 0 || isClearing}
              aria-label="Clear chat history"
            >
              {isClearing ? "Clearing…" : "Clear history"}
            </button>
          </div>
          {clearError ? (
            <p className={styles.toolbarError} role="alert">
              {clearError}
            </p>
          ) : null}
          <div className={styles.messageList} role="log" aria-live="polite">
            {messages.length === 0 ? (
              <EmptyConversation />
            ) : (
              messages.map((message) => (
                <MessageBubble
                  key={message.id}
                  message={message}
                  isThinking={message.id === thinkingMessageId}
                />
              ))
            )}
            <div ref={listEndRef} />
          </div>

          <form className={styles.composer} onSubmit={handleSubmit}>
            {customComposerChips.length > 0 ? (
              <div
                className={styles.customScopeChipsWrap}
                role="list"
                aria-label="Sources included in this message"
              >
                {customComposerChips.map((chip) =>
                  chip.kind === "folder" ? (
                    <div
                      key={`folder-${chip.pathKey}`}
                      className={styles.customScopeChip}
                      role="listitem"
                    >
                      <span className={styles.customScopeChipLabel} title={chip.label}>
                        {chip.label}
                      </span>
                      <button
                        type="button"
                        className={styles.customScopeChipRemove}
                        onClick={() => removeCustomFolderChip(chip.pathKey)}
                        disabled={isSending}
                        aria-label={`Remove folder ${chip.label} from custom scope`}
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    </div>
                  ) : (
                    <div
                      key={chip.sourceId}
                      className={styles.customScopeChip}
                      role="listitem"
                    >
                      <span className={styles.customScopeChipLabel} title={chip.label}>
                        {chip.label}
                      </span>
                      <button
                        type="button"
                        className={styles.customScopeChipRemove}
                        onClick={() => removeLooseCustomSourceChip(chip.sourceId)}
                        disabled={isSending}
                        aria-label={`Remove ${chip.label} from custom scope`}
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    </div>
                  ),
                )}
              </div>
            ) : null}
            <label htmlFor="chat-composer" className={styles.visuallyHidden}>
              Write a message
            </label>
            <textarea
              id="chat-composer"
              ref={textareaRef}
              className={styles.textarea}
              placeholder="Ask a question about Scripture or the Message..."
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleKeyDown}
              rows={3}
              disabled={isSending}
              autoFocus
            />
            <div className={styles.composerFoot}>
              <p className={styles.composerHint}>
                Enter to send · Shift + Enter for a newline
              </p>
              <button
                type="submit"
                className={styles.sendButton}
                disabled={
                  isSending || draft.trim().length === 0 || customScopeInvalid
                }
              >
                {isSending ? "Sending…" : "Send"}
              </button>
            </div>
            {customScopeInvalid ? (
              <p className={styles.sendError} role="status">
                Pick at least one source to use Custom scope.
              </p>
            ) : null}
            {sendError ? (
              <p className={styles.sendError} role="alert">
                {sendError}
              </p>
            ) : null}
          </form>
        </div>
      </div>
    </section>
  );
}

function MessageBubble({ message, isThinking }: {
  message: ChatMessageSummary;
  isThinking: boolean;
}) {
  const isUser = message.role === "user";
  const failedReply = !isUser && isRepeatedReply(message.content);
  return (
    <article
      className={`${styles.bubble} ${isUser ? styles.bubbleUser : styles.bubbleAssistant}`}
      aria-label={isUser ? "Your message" : "Assistant message"}
    >
      <header className={styles.bubbleHeader}>
        <span className={styles.bubbleRole}>{isUser ? "You" : message.role}</span>
        <time className={styles.bubbleTime} dateTime={message.createdAt}>
          {formatTimestamp(message.createdAt)}
        </time>
      </header>
      <div className={styles.bubbleBody}>
        {failedReply ? (
          <p>The model failed to produce an answer. Send the question again to retry.</p>
        ) : message.content ? (
          <MessageMarkdown
            content={message.content}
            citations={isUser ? undefined : message.citations}
          />
        ) : null}
        {isThinking ? (
          <span className={styles.thinking} role="status">
            Thinking
            <span className={styles.thinkingDots} aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
          </span>
        ) : null}
      </div>
    </article>
  );
}

/**
 * Renders assistant/user text as Markdown (headings, lists, code, GFM tables).
 * Links to http(s) open in a new tab; relative/hash links stay in-page.
 * When `citations` is present, `[C1]` is rewritten to `[[C1]](cite:C1)` before
 * parsing so links always render as `CitationAnchor` (after stream `done` or
 * when history loads with `retrieval_debug` chunk ids).
 */
function MessageMarkdown({
  content,
  citations,
}: {
  content: string;
  citations?: Record<string, ChatCitation>;
}) {
  const citationLabelSet = useMemo(
    () => collectCitationLabelsFromContentAndRecord(content, citations),
    [content, citations],
  );

  const markdownSource = useMemo(() => {
    if (citationLabelSet.size === 0) {
      return content;
    }
    return injectCitationMarkdownLinks(content, citationLabelSet);
  }, [content, citationLabelSet]);

  const remarkPlugins = useMemo(() => [remarkGfm, remarkBreaks], []);

  /** react-markdown strips non-allowlisted schemes; `cite:` must pass through or `CitationAnchor` never mounts. */
  const urlTransform = useCallback<UrlTransform>((url) => {
    if (url.startsWith("cite:")) {
      return url;
    }
    return defaultUrlTransform(url);
  }, []);

  const components = useMemo(
    () => ({
      a: ({
        href,
        children,
        node,
        ...anchorProps
      }: AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) => {
        void node;
        if (href?.startsWith("cite:")) {
          const label = href.slice("cite:".length);
          return (
            <CitationAnchor
              label={label}
              citation={citations?.[label]}
              anchorProps={anchorProps}
            >
              {children}
            </CitationAnchor>
          );
        }
        const isExternal =
          href != null &&
          (href.startsWith("http://") || href.startsWith("https://"));
        return (
          <a
            href={href}
            {...anchorProps}
            {...(isExternal
              ? { target: "_blank", rel: "noopener noreferrer" }
              : {})}
          >
            {children}
          </a>
        );
      },
      table: ({
        children,
        node,
        ...tableProps
      }: HTMLAttributes<HTMLTableElement> & { node?: unknown }) => {
        void node;
        return (
          <div className={styles.markdownTableScroll}>
            <table {...tableProps}>{children}</table>
          </div>
        );
      },
    }),
    [citations],
  );

  return (
    <div className={styles.markdownBody}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        components={components}
        urlTransform={urlTransform}
      >
        {markdownSource}
      </ReactMarkdown>
    </div>
  );
}

function EmptyConversation() {
  return (
    <div className={styles.empty} role="status" aria-live="polite">
      <p className={styles.emptyTitle}>No messages yet.</p>
      <p className={styles.emptyBody}>
        Send your first message below. Assistant replies stream in token-by-token,
        grounded in the curated source catalog.
      </p>
    </div>
  );
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Minimal SSE reader for the chat stream. We can't use the browser EventSource
 * API because it only supports GET requests; instead we hand-parse the
 * `event:` / `data:` frame format produced by the Route Handler.
 */
async function consumeChatStream(
  body: ReadableStream<Uint8Array>,
  handlers: {
    onUserMessage: (message: ChatMessageSummary) => void;
    onDelta: (text: string, phase?: "context") => void;
    onDone: (message: ChatMessageSummary) => void;
    onError: (message: string) => void;
  },
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffered = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffered += decoder.decode(value, { stream: true });

      // SSE frames are separated by a blank line (`\n\n`). Process every
      // complete frame in the buffer; keep the trailing partial for the next
      // chunk.
      let separatorIndex = buffered.indexOf("\n\n");
      while (separatorIndex !== -1) {
        const rawFrame = buffered.slice(0, separatorIndex);
        buffered = buffered.slice(separatorIndex + 2);
        dispatchSseFrame(rawFrame, handlers);
        separatorIndex = buffered.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function dispatchSseFrame(
  rawFrame: string,
  handlers: {
    onUserMessage: (message: ChatMessageSummary) => void;
    onDelta: (text: string, phase?: "context") => void;
    onDone: (message: ChatMessageSummary) => void;
    onError: (message: string) => void;
  },
): void {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of rawFrame.split("\n")) {
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trim());
    }
  }
  if (dataLines.length === 0) {
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(dataLines.join("\n"));
  } catch {
    return;
  }
  switch (event) {
    case "user_message":
      handlers.onUserMessage(
        (payload as { message: ChatMessageSummary }).message,
      );
      break;
    case "delta": {
      const { text, phase } = payload as { text: string; phase?: "context" };
      handlers.onDelta(text ?? "", phase);
      break;
    }
    case "done":
      handlers.onDone((payload as { message: ChatMessageSummary }).message);
      break;
    case "error":
      handlers.onError(
        (payload as { message?: string }).message ?? "Stream error",
      );
      break;
  }
}
