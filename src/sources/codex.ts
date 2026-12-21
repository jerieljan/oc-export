import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { text as readText } from "node:stream/consumers";
import {
  type CodexParentMetadata,
  codexParentId,
  isRolloutFile,
  openTranscript,
} from "../rollout.js";
import { codexStatePath, readThreadMetadata, type ThreadMetadata } from "./codex-state.js";
import { normalizeDirectory } from "./session-list.js";
import type { SessionRow, Source, SourceOptions } from "./types.js";

interface CodexSessionEntry {
  sessionId: string;
  filePath: string;
  fileMtimeMs: number;
  cwd: string;
  parentThreadId?: string;
  // Resolved lazily; used when the session index has no title for the file.
  firstPrompt?: string;
}

interface CodexIndexEntry {
  id: string;
  thread_name?: string;
  updated_at?: string;
}

function getSessionsPath(options: SourceOptions): string {
  return options.config.codex.sessionsPath;
}

function getArchivedPath(options: SourceOptions): string {
  return options.config.codex.archivedPath;
}

function getLimit(options: SourceOptions): number {
  return options.config.codex.limit;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`;
}

async function* transcriptLines(file: string) {
  const input = openTranscript(file);
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    yield* lines;
  } finally {
    lines.close();
    input.destroy();
  }
}

interface RolloutMetaPayload extends CodexParentMetadata {
  session_id?: string;
  id?: string;
  timestamp?: string;
  cwd?: string;
}

/** Parse the session_meta first line. Returns null for unsupported files. */
async function parseRolloutMeta(filePath: string): Promise<CodexSessionEntry | null> {
  try {
    for await (const line of transcriptLines(filePath)) {
      const parsed = JSON.parse(line) as {
        type?: string;
        payload?: RolloutMetaPayload;
      };
      if (parsed.type !== "session_meta" || typeof parsed.payload !== "object") return null;
      const payload = parsed.payload ?? {};
      // `id` is the rollout's own thread id. Subagent rollouts reuse the
      // parent's id for `session_id`, so `id` is the reliable identity.
      const sessionId =
        typeof payload.id === "string" && payload.id
          ? payload.id
          : typeof payload.session_id === "string"
            ? payload.session_id
            : undefined;
      if (!sessionId) return null;
      return {
        sessionId,
        filePath,
        fileMtimeMs: fs.statSync(filePath).mtimeMs,
        cwd: typeof payload.cwd === "string" ? payload.cwd : "",
        parentThreadId: codexParentId(payload),
      };
    }
    return null;
  } catch {
    return null;
  }
}

function listJsonlFiles(root: string): string[] {
  const files: string[] = [];
  if (!fs.existsSync(root)) return files;

  const visit = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
      } else if (entry.isFile() && isRolloutFile(entry.name)) {
        files.push(fullPath);
      }
    }
  };

  visit(root);
  return files;
}

function readSessionIndex(indexPath: string): Map<string, CodexIndexEntry> {
  const index = new Map<string, CodexIndexEntry>();
  try {
    const text = fs.readFileSync(indexPath, "utf-8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as CodexIndexEntry;
        if (typeof parsed?.id === "string") {
          // Later lines win; the index is rewritten with the newest titles.
          index.set(parsed.id, parsed);
        }
      } catch {
        // Skip malformed lines.
      }
    }
  } catch {
    // A missing index is fine; titles fall back to first prompts.
  }
  return index;
}

/**
 * Codex injects ambient context as user-role messages that always start with
 * a tag such as <environment_context>; real prompts never do. Good enough
 * for title fallback without parsing the whole file.
 */
export function isInjectedPrompt(text: string): boolean {
  return text.trimStart().startsWith("<");
}

async function extractFirstPrompt(filePath: string, maxBytes = 524288): Promise<string> {
  let bytes = 0;
  try {
    for await (const line of transcriptLines(filePath)) {
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > maxBytes) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const record = JSON.parse(trimmed) as {
          type?: string;
          payload?: { type?: string; role?: string; content?: unknown };
        };
        if (record.type !== "response_item" || record.payload?.type !== "message") continue;
        if (record.payload.role !== "user") continue;
        const content = record.payload.content;
        const prompt =
          typeof content === "string"
            ? content.trim()
            : Array.isArray(content)
              ? content
                  .map((part) =>
                    typeof part === "object" && part !== null && (part as { text?: unknown }).text
                      ? String((part as { text: unknown }).text)
                      : "",
                  )
                  .join("\n")
                  .trim()
              : "";
        if (prompt && !isInjectedPrompt(prompt)) {
          return prompt.replace(/\s+/g, " ").trim();
        }
      } catch {}
    }
  } catch {
    // Fall through to the empty prompt.
  }
  return "";
}

interface ScanResult {
  entries: CodexSessionEntry[];
  titles: Map<string, CodexIndexEntry>;
  threads: Map<string, ThreadMetadata>;
}

// Scanning reads the first line of every rollout, so cache the last result
// per process. The CLI is short-lived; the picker, --session lookups, child
// lookups and exports all need the entries and would otherwise rescan.
let scanCache: {
  sessionsPath: string;
  archivedPath: string;
  statePath: string;
  result: ScanResult;
} | null = null;

async function scanSessions(options: SourceOptions): Promise<ScanResult> {
  const sessionsPath = getSessionsPath(options);
  const archivedPath = getArchivedPath(options);
  const statePath = codexStatePath(options.config.codex);
  if (
    scanCache?.sessionsPath === sessionsPath &&
    scanCache.archivedPath === archivedPath &&
    scanCache.statePath === statePath
  ) {
    return scanCache.result;
  }

  const byId = new Map<string, CodexSessionEntry>();
  for (const filePath of [...listJsonlFiles(sessionsPath), ...listJsonlFiles(archivedPath)]) {
    const entry = await parseRolloutMeta(filePath);
    if (!entry) continue;
    const existing = byId.get(entry.sessionId);
    // The same session can exist in sessions/ and archived_sessions/; keep
    // the most recently written copy.
    if (!existing || existing.fileMtimeMs < entry.fileMtimeMs) {
      byId.set(entry.sessionId, entry);
    }
  }

  // The index lives in the Codex home directory (~/.codex), which is the
  // parent of both default paths.
  const titles = readSessionIndex(path.join(path.dirname(sessionsPath), "session_index.jsonl"));

  const threads = await readThreadMetadata(statePath).catch(
    () => new Map<string, ThreadMetadata>(),
  );
  const result: ScanResult = { entries: [...byId.values()], titles, threads };
  scanCache = { sessionsPath, archivedPath, statePath, result };
  return result;
}

function resolveUpdatedAt(entry: CodexSessionEntry, { titles, threads }: ScanResult): number {
  const indexEntry = titles.get(entry.sessionId);
  const thread = threads.get(entry.sessionId);
  const updatedAt = indexEntry?.updated_at ? Date.parse(indexEntry.updated_at) : NaN;
  return thread?.updated_at ?? (Number.isNaN(updatedAt) ? entry.fileMtimeMs : updatedAt);
}

async function entryToRow(entry: CodexSessionEntry, scan: ScanResult): Promise<SessionRow> {
  const indexEntry = scan.titles.get(entry.sessionId);
  const thread = scan.threads.get(entry.sessionId);
  let title = thread?.name ?? indexEntry?.thread_name?.trim() ?? "";
  if (!title) {
    if (entry.firstPrompt === undefined) {
      entry.firstPrompt = await extractFirstPrompt(entry.filePath);
    }
    title = truncate(entry.firstPrompt, 120);
  }
  return {
    id: entry.sessionId,
    title: title || "Codex session",
    directory: entry.cwd,
    time_updated: resolveUpdatedAt(entry, scan),
  };
}

function findEntry(entries: CodexSessionEntry[], idOrSuffix: string): CodexSessionEntry {
  if (!idOrSuffix) {
    throw new Error(`Codex session not found: ${idOrSuffix}`);
  }
  const exact = entries.find((entry) => entry.sessionId === idOrSuffix);
  if (exact) return exact;

  const matches = entries.filter((entry) => entry.sessionId.endsWith(idOrSuffix));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`Ambiguous suffix "${idOrSuffix}" matches ${matches.length} Codex sessions.`);
  }
  throw new Error(`Codex session not found: ${idOrSuffix}`);
}

export async function listSessions(options: SourceOptions): Promise<SessionRow[]> {
  const scan = await scanSessions(options);
  const target =
    options.directory === undefined ? undefined : normalizeDirectory(options.directory);
  const selected = scan.entries
    .filter(
      (entry) =>
        target === undefined || (entry.cwd !== "" && normalizeDirectory(entry.cwd) === target),
    )
    .map((entry) => ({ entry, updatedAt: resolveUpdatedAt(entry, scan) }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, getLimit(options));

  const rows: SessionRow[] = [];
  for (const { entry } of selected) {
    rows.push(await entryToRow(entry, scan));
  }
  return rows;
}

export async function findSessionById(
  idOrSuffix: string,
  options: SourceOptions,
): Promise<SessionRow> {
  const scan = await scanSessions(options);
  return entryToRow(findEntry(scan.entries, idOrSuffix), scan);
}

export async function findChildSessions(
  parentId: string,
  options: SourceOptions,
): Promise<SessionRow[]> {
  const scan = await scanSessions(options);
  const children = [];
  for (const entry of scan.entries) {
    if (entry.parentThreadId === parentId) children.push(await entryToRow(entry, scan));
  }
  return children.sort((a, b) => a.time_updated - b.time_updated);
}

export async function exportSessionToFile(
  id: string,
  outputPath: string,
  options: SourceOptions,
): Promise<string> {
  const { entries, titles, threads } = await scanSessions(options);
  const entry = findEntry(entries, id);

  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const indexEntry = titles.get(entry.sessionId);
  const title = threads.get(entry.sessionId)?.name ?? indexEntry?.thread_name?.trim();
  if (!title && !entry.filePath.endsWith(".zst")) {
    // Nothing to enrich; copy the rollout verbatim.
    fs.copyFileSync(entry.filePath, outputPath);
    return outputPath;
  }

  // Inject the indexed title into the session_meta payload so the extractor
  // sees the real thread name instead of falling back to a first prompt.
  const text = await readText(openTranscript(entry.filePath));
  if (!title) {
    fs.writeFileSync(outputPath, text);
    return outputPath;
  }
  const newline = text.indexOf("\n");
  const firstLine = newline === -1 ? text : text.slice(0, newline);
  const rest = newline === -1 ? "" : text.slice(newline + 1);
  let outputText: string;
  try {
    const parsed = JSON.parse(firstLine) as {
      type?: string;
      payload?: Record<string, unknown>;
    };
    if (
      parsed.type === "session_meta" &&
      typeof parsed.payload === "object" &&
      parsed.payload !== null
    ) {
      parsed.payload.thread_name = title;
      outputText = `${JSON.stringify(parsed)}\n${rest}`;
    } else {
      outputText = text;
    }
  } catch {
    outputText = text;
  }
  fs.writeFileSync(outputPath, outputText, "utf-8");
  return outputPath;
}

export const codexSource: Source = {
  name: "codex",
  label: "OpenAI Codex",
  listSessions,
  findSessionById,
  findChildSessions,
  exportSessionToFile,
};
