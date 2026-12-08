import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import { resolveNavigationConfig } from "../src/config.js";
import { renderAssistantTurn, renderTurnScrubber } from "../src/render/components.js";
import { sanitizeText } from "../src/sanitize.js";
import type { Turn } from "../src/types.js";

function makeTurns(count: number): Turn[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
    thinking: [],
    tools: [],
    content: `turn ${i}`,
    synthetic: [],
  }));
}

describe("renderTurnScrubber", () => {
  test("is hidden when navigation is disabled", () => {
    const nav = resolveNavigationConfig({ enabled: false });
    expect(renderTurnScrubber(makeTurns(5), nav)).toBe("");
  });

  test("is hidden below the minTurns threshold", () => {
    const nav = resolveNavigationConfig({ minTurns: 10 });
    expect(renderTurnScrubber(makeTurns(5), nav)).toBe("");
  });

  test("renders one link per turn and a progress bar by default", () => {
    const html = renderTurnScrubber(makeTurns(3), resolveNavigationConfig());
    expect(html).toContain("turn-scrubber");
    expect(html).toContain("turn-scrubber-progress");
    expect(html.match(/data-turn="/g)).toHaveLength(3);
  });

  test("omits the progress bar when progressBar is false", () => {
    const html = renderTurnScrubber(makeTurns(3), resolveNavigationConfig({ progressBar: false }));
    expect(html).not.toContain("turn-scrubber-progress");
  });

  test("roleColor adds per-role classes", () => {
    const html = renderTurnScrubber(makeTurns(2), resolveNavigationConfig({ roleColor: true }));
    expect(html).toContain("role-user");
    expect(html).toContain("role-assistant");
  });
});

describe("renderAssistantTurn references", () => {
  test("renders http/https links and neutralizes unsafe URL schemes", () => {
    const turn: Turn = {
      role: "assistant",
      thinking: [],
      tools: [],
      content: "See【1】and【2】.",
      synthetic: [],
      references: [
        { index: 1, title: "Docs", url: "https://example.com/docs" },
        { index: 2, title: "Bad", url: "javascript:alert(1)" },
      ],
    };
    const html = renderAssistantTurn(turn, 0);
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).not.toContain("javascript:alert(1)");
    expect(html).toContain("<span>2. Bad</span>");
  });
});

describe("sanitizeText", () => {
  test("sanitizes local paths inside backticks while keeping slash commands intact", () => {
    const cwdFile = path.join(process.cwd(), "src/render.ts");
    const homeFile = path.join(os.homedir(), "notes/todo.md");
    const input = `Run \`/model\` after editing \`${cwdFile}\` and \`${homeFile}\`.`;
    const output = sanitizeText(input);
    expect(output).toContain("`/model`");
    expect(output).toContain("`./src/render.ts`");
    expect(output).toContain("`~/notes/todo.md`");
    expect(output).not.toContain(os.homedir());
  });
});
