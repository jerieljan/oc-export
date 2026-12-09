import { claudeSource } from "./claude.js";
import { codexSource } from "./codex.js";
import { opencodeSource } from "./opencode.js";
import { opencode2Source } from "./opencode2.js";
import { piSource } from "./pi.js";
import { t3Source } from "./t3.js";
import type { Source } from "./types.js";

const sources: Source[] = [
  opencodeSource,
  opencode2Source,
  claudeSource,
  piSource,
  codexSource,
  t3Source,
];

export function registerSource(source: Source): void {
  sources.unshift(source);
}

export function getSources(): readonly Source[] {
  return sources;
}

export function getSource(name: string): Source {
  const source = sources.find((s) => s.name === name);
  if (!source) {
    throw new Error(
      `Unknown extractor/source: ${name}. ` + `Supported: ${sources.map((s) => s.name).join(", ")}`,
    );
  }
  return source;
}

export type { Source, SourceOptions } from "./types.js";
export { claudeSource, codexSource, opencode2Source, opencodeSource, piSource, t3Source };
