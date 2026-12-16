import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DeveloperSettingsPanel } from "@/app/workspace/chat/developer-settings-panel";
import {
  CHAT_DEVELOPER_PRESETS,
  DEFAULT_CHAT_DEVELOPER_SETTINGS,
} from "@/lib/chat/developer-settings";

function renderPanel(
  supportsTemperature: boolean,
  settings = DEFAULT_CHAT_DEVELOPER_SETTINGS,
): string {
  return renderToStaticMarkup(
    createElement(DeveloperSettingsPanel, {
      settings,
      capabilities: { supportsTemperature },
      onChange: vi.fn(),
      disabled: false,
    }),
  );
}

describe("DeveloperSettingsPanel", () => {
  it.each(CHAT_DEVELOPER_PRESETS)(
    "selects $label when the settings match",
    ({ id, label, settings }) => {
      expect(renderPanel(true, { ...settings })).toContain(
        `<option value="${id}" selected="">${label}</option>`,
      );
    },
  );

  it("shows Custom when a preset setting is edited", () => {
    const markup = renderPanel(true, {
      ...DEFAULT_CHAT_DEVELOPER_SETTINGS,
      retrievalLimit: 16,
    });

    expect(markup).toContain('<option value="" disabled="" selected="">Custom</option>');
  });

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
