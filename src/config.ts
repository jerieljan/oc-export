import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import stripJsonComments from "strip-json-comments";
import { expandHome } from "./util.js";

export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), ".config/oc-export/config.jsonc");

export interface PickerConfig {
  databasePath: string;
  limit: number;
}

export interface ClaudeConfig {
  projectsPath: string;
  limit: number;
}

export interface PiConfig {
  sessionsPath: string;
  limit: number;
}

export interface CodexConfig {
  sessionsPath: string;
  archivedPath: string;
  limit: number;
}

export interface SessionSummaryConfig {
  enabled?: boolean;
  prompt?: string;
  collapsed?: boolean;
}

export interface SummarizeConfig {
  enabled?: boolean;
  model?: string;
  always?: boolean;
  prompt?: string;
  thinkingPrompt?: string;
  toolsPrompt?: string;
  sessionSummary?: SessionSummaryConfig;
}

export interface NavigationConfig {
  enabled?: boolean;
  minTurns?: number;
  progressBar?: boolean;
  roleColor?: boolean;
}

/** NavigationConfig with every field resolved to its effective value. */
export type ResolvedNavigationConfig = Required<NavigationConfig>;

// Single owner of navigation defaults; the renderer consumes resolved values.
export function resolveNavigationConfig(navigation?: NavigationConfig): ResolvedNavigationConfig {
  return {
    enabled: navigation?.enabled ?? true,
    minTurns: navigation?.minTurns ?? 0,
    progressBar: navigation?.progressBar ?? true,
    roleColor: navigation?.roleColor ?? false,
  };
}

/** SessionSummaryConfig with every field resolved to its effective value. */
export interface ResolvedSessionSummaryConfig {
  enabled: boolean;
  prompt?: string;
  collapsed: boolean;
}

/** SummarizeConfig with every field resolved to its effective value. */
export interface ResolvedSummarizeConfig {
  enabled: boolean;
  model?: string;
  always: boolean;
  prompt?: string;
  thinkingPrompt?: string;
  toolsPrompt?: string;
  sessionSummary?: ResolvedSessionSummaryConfig;
}

// Single owner of summarize defaults; main() consumes resolved values.
export function resolveSummarizeConfig(summarize?: SummarizeConfig): ResolvedSummarizeConfig {
  if (!summarize) {
    return { enabled: false, always: false };
  }
  return {
    enabled: summarize.enabled ?? false,
    always: summarize.always ?? false,
    model: summarize.model,
    prompt: summarize.prompt,
    thinkingPrompt: summarize.thinkingPrompt,
    toolsPrompt: summarize.toolsPrompt,
    sessionSummary: summarize.sessionSummary
      ? {
          enabled: summarize.sessionSummary.enabled ?? false,
          prompt: summarize.sessionSummary.prompt,
          collapsed: summarize.sessionSummary.collapsed ?? true,
        }
      : undefined,
  };
}

export interface UserConfig {
  raw?: boolean;
  extractor?: string;
  username?: string;
  picker?: Partial<PickerConfig>;
  t3?: Partial<PickerConfig>;
  claude?: Partial<ClaudeConfig>;
  pi?: Partial<PiConfig>;
  codex?: Partial<CodexConfig>;
  summarize?: SummarizeConfig;
  navigation?: NavigationConfig;
}

export interface ResolvedConfig {
  raw: boolean;
  extractor: string;
  username?: string;
  picker: PickerConfig;
  t3: PickerConfig;
  claude: ClaudeConfig;
  pi: PiConfig;
  codex: CodexConfig & { sqliteHome?: string };
  summarize?: ResolvedSummarizeConfig;
  navigation?: ResolvedNavigationConfig;
}

function defaultDatabasePath(): string {
  const dataHome = process.env.XDG_DATA_HOME;
  const base =
    dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(os.homedir(), ".local/share");
  return path.join(base, "opencode/opencode.db");
}

export const DEFAULT_PICKER_CONFIG: PickerConfig = {
  get databasePath() {
    return defaultDatabasePath();
  },
  limit: 20,
};

export const DEFAULT_CLAUDE_CONFIG: ClaudeConfig = {
  projectsPath: path.join(os.homedir(), ".claude/projects"),
  limit: DEFAULT_PICKER_CONFIG.limit,
};

export const DEFAULT_PI_CONFIG: PiConfig = {
  sessionsPath: path.join(os.homedir(), ".pi/agent/sessions"),
  limit: DEFAULT_PICKER_CONFIG.limit,
};

function resolveCodexConfig(
  config?: Partial<CodexConfig>,
  pickerLimit = DEFAULT_PICKER_CONFIG.limit,
): ResolvedConfig["codex"] {
  const home = expandHome(process.env.CODEX_HOME || "~/.codex");
  return {
    sessionsPath: config?.sessionsPath
      ? expandHome(config.sessionsPath)
      : path.join(home, "sessions"),
    archivedPath: config?.archivedPath
      ? expandHome(config.archivedPath)
      : path.join(home, "archived_sessions"),
    sqliteHome:
      !config?.sessionsPath && process.env.CODEX_SQLITE_HOME
        ? expandHome(process.env.CODEX_SQLITE_HOME)
        : undefined,
    limit: config?.limit ?? pickerLimit,
  };
}

export const DEFAULT_CODEX_CONFIG = resolveCodexConfig();

function resolveT3Config(
  config?: Partial<PickerConfig>,
  limit = DEFAULT_PICKER_CONFIG.limit,
): PickerConfig {
  return {
    databasePath: config?.databasePath
      ? expandHome(config.databasePath)
      : path.join(expandHome(process.env.T3CODE_HOME || "~/.t3"), "userdata/statev2.sqlite"),
    limit: config?.limit ?? limit,
  };
}

export const DEFAULT_CONFIG: ResolvedConfig = {
  raw: false,
  extractor: "opencode2",
  picker: DEFAULT_PICKER_CONFIG,
  t3: resolveT3Config(),
  claude: DEFAULT_CLAUDE_CONFIG,
  pi: DEFAULT_PI_CONFIG,
  codex: DEFAULT_CODEX_CONFIG,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateBoolean(value: unknown, key: string): asserts value is boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`Config error: "${key}" must be a boolean`);
  }
}

function validateString(value: unknown, key: string): asserts value is string | undefined {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`Config error: "${key}" must be a string`);
  }
}

function validatePositiveNumber(value: unknown, key: string): asserts value is number | undefined {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value <= 0)) {
    throw new Error(`Config error: "${key}" must be a positive number`);
  }
}

function validateNonNegativeInteger(
  value: unknown,
  key: string,
): asserts value is number | undefined {
  if (value !== undefined && (typeof value !== "number" || value < 0 || !Number.isInteger(value))) {
    throw new Error(`Config error: "${key}" must be a non-negative integer`);
  }
}

function validateUserConfig(config: UserConfig): ResolvedConfig {
  validateBoolean(config.raw, "raw");
  validateString(config.extractor, "extractor");
  validateString(config.username, "username");

  if (config.picker !== undefined && !isPlainObject(config.picker)) {
    throw new Error('Config error: "picker" must be an object');
  }

  validateString(config.picker?.databasePath, "picker.databasePath");
  validatePositiveNumber(config.picker?.limit, "picker.limit");

  if (config.claude !== undefined && !isPlainObject(config.claude)) {
    throw new Error('Config error: "claude" must be an object');
  }

  validateString(config.claude?.projectsPath, "claude.projectsPath");
  validatePositiveNumber(config.claude?.limit, "claude.limit");

  if (config.t3 !== undefined && !isPlainObject(config.t3))
    throw new Error('Config error: "t3" must be an object');
  validateString(config.t3?.databasePath, "t3.databasePath");
  validatePositiveNumber(config.t3?.limit, "t3.limit");

  if (config.pi !== undefined && !isPlainObject(config.pi)) {
    throw new Error('Config error: "pi" must be an object');
  }

  validateString(config.pi?.sessionsPath, "pi.sessionsPath");
  validatePositiveNumber(config.pi?.limit, "pi.limit");

  if (config.codex !== undefined && !isPlainObject(config.codex)) {
    throw new Error('Config error: "codex" must be an object');
  }

  validateString(config.codex?.sessionsPath, "codex.sessionsPath");
  validateString(config.codex?.archivedPath, "codex.archivedPath");
  validatePositiveNumber(config.codex?.limit, "codex.limit");

  if (config.summarize !== undefined && !isPlainObject(config.summarize)) {
    throw new Error('Config error: "summarize" must be an object');
  }

  if (config.summarize) {
    validateBoolean(config.summarize.enabled, "summarize.enabled");
    validateBoolean(config.summarize.always, "summarize.always");
    validateString(config.summarize.model, "summarize.model");
    validateString(config.summarize.prompt, "summarize.prompt");
    validateString(config.summarize.thinkingPrompt, "summarize.thinkingPrompt");
    validateString(config.summarize.toolsPrompt, "summarize.toolsPrompt");

    if (
      config.summarize.sessionSummary !== undefined &&
      !isPlainObject(config.summarize.sessionSummary)
    ) {
      throw new Error('Config error: "summarize.sessionSummary" must be an object');
    }

    if (config.summarize.sessionSummary) {
      validateBoolean(config.summarize.sessionSummary.enabled, "summarize.sessionSummary.enabled");
      validateString(config.summarize.sessionSummary.prompt, "summarize.sessionSummary.prompt");
      validateBoolean(
        config.summarize.sessionSummary.collapsed,
        "summarize.sessionSummary.collapsed",
      );
    }
  }

  if (config.navigation !== undefined && !isPlainObject(config.navigation)) {
    throw new Error('Config error: "navigation" must be an object');
  }

  if (config.navigation) {
    validateBoolean(config.navigation.enabled, "navigation.enabled");
    validateNonNegativeInteger(config.navigation.minTurns, "navigation.minTurns");
    validateBoolean(config.navigation.progressBar, "navigation.progressBar");
    validateBoolean(config.navigation.roleColor, "navigation.roleColor");
  }

  const pickerLimit = config.picker?.limit ?? DEFAULT_PICKER_CONFIG.limit;

  return {
    raw: config.raw ?? DEFAULT_CONFIG.raw,
    extractor: config.extractor ?? DEFAULT_CONFIG.extractor,
    username: config.username,
    picker: {
      databasePath: config.picker?.databasePath
        ? expandHome(config.picker.databasePath)
        : DEFAULT_PICKER_CONFIG.databasePath,
      limit: pickerLimit,
    },
    claude: {
      projectsPath: config.claude?.projectsPath
        ? expandHome(config.claude.projectsPath)
        : DEFAULT_CLAUDE_CONFIG.projectsPath,
      limit: config.claude?.limit ?? pickerLimit,
    },
    pi: {
      sessionsPath: config.pi?.sessionsPath
        ? expandHome(config.pi.sessionsPath)
        : DEFAULT_PI_CONFIG.sessionsPath,
      limit: config.pi?.limit ?? pickerLimit,
    },
    t3: resolveT3Config(config.t3, pickerLimit),
    codex: resolveCodexConfig(config.codex, pickerLimit),
    summarize: config.summarize ? resolveSummarizeConfig(config.summarize) : undefined,
    navigation: resolveNavigationConfig(config.navigation),
  };
}

// Returns a fresh copy of the defaults so callers can mutate the resolved
// config (e.g. overriding the extractor from a CLI flag) without affecting
// the shared DEFAULT_CONFIG object.
function freshDefaultConfig(): ResolvedConfig {
  return {
    ...DEFAULT_CONFIG,
    picker: { ...DEFAULT_CONFIG.picker },
    claude: { ...DEFAULT_CONFIG.claude },
    pi: { ...DEFAULT_CONFIG.pi },
    t3: resolveT3Config(),
    codex: resolveCodexConfig(),
  };
}

export function loadConfig(configPath: string = DEFAULT_CONFIG_PATH): ResolvedConfig {
  if (!fs.existsSync(configPath)) {
    return freshDefaultConfig();
  }

  let text: string;
  try {
    text = fs.readFileSync(configPath, "utf-8");
  } catch (err) {
    throw new Error(`Failed to read config file ${configPath}: ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(text));
  } catch (err) {
    throw new Error(`Failed to parse config file ${configPath}: ${(err as Error).message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Config error: ${configPath} must contain a JSON object`);
  }

  return validateUserConfig(parsed as UserConfig);
}
