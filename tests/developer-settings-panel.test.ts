import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DeveloperSettingsPanel } from "@/app/workspace/chat/developer-settings-panel";
import { DEFAULT_CHAT_DEVELOPER_SETTINGS } from "@/lib/chat/developer-settings";

function renderPanel(supportsTemperature: boolean): string {
  return renderToStaticMarkup(
    createElement(DeveloperSettingsPanel, {
      settings: DEFAULT_CHAT_DEVELOPER_SETTINGS,
      capabilities: { supportsTemperature },
      onChange: vi.fn(),
      disabled: false,
    }),
  );
}

describe("DeveloperSettingsPanel", () => {
  it("shows temperature when the selected model supports it", () => {
    const markup = renderPanel(true);

    expect(markup).toContain('id="temperature"');
    expect(markup).not.toContain("Sampling is managed by this model.");
  });

  it("hides temperature when the selected model does not support it", () => {
    const markup = renderPanel(false);

    expect(markup).not.toContain('id="temperature"');
    expect(markup).toContain("Sampling is managed by this model.");
  });
});
