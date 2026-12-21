import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { selectRecentSessions } from "./session-list.js";
import type { SessionRow, Source, SourceOptions } from "./types.js";

interface PiSessionFile {
  filePath: string;
  sessionId: string;
  title: string;
  directory: string;
  time_updated: number;
}

function getSessionsPath(options: SourceOptions): string {
  return options.config.pi.sessionsPath;
}

function getLimit(options: SourceOptions): number {
  return options.config.pi.limit;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3)}...`;
}

function normalizeDirectoryName(dirName: string): string {
  // Pi directories are encoded as --<cwd-with-dashes>--
  return dirName.replace(/^--/, "").replace(/--$/, "").replace(/-/g, "/");
}

function extractUuidFromFileName(fileName: string): string | undefined {
  const base = path.basename(fileName, ".jsonl");
  const match = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return match?.[1];
}

async function readSessionInfo(filePath: string): Promise<PiSessionFile | null> {
  try {
    const stat = fs.statSync(filePath);
    const input = fs.createReadStream(filePath, { encoding: "utf-8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });

    let header: Record<string, unknown> | undefined;
    let title: string | undefined;
    let cwd: string | undefined;
    let sessionId: string | undefined;
    let lineCount = 0;

    try {
      for await (const rawLine of lines) {
        if (lineCount++ >= 200) break;
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          if (obj.type === "session" && !header) {
            header = obj;
            if (typeof obj.id === "string") sessionId = obj.id;
            if (typeof obj.cwd === "string") cwd = obj.cwd;
          }
          if (obj.type === "session_info" && typeof obj.name === "string" && !title) {
            title = obj.name;
          }
          if (
            obj.type === "message" &&
            typeof obj.message === "object" &&
            obj.message !== null &&
            (obj.message as Record<string, unknown>).role === "user" &&
            !title
          ) {
            const content = (obj.message as Record<string, unknown>).content;
            let prompt = "";
            if (typeof content === "string") {
              prompt = content;
            } else if (Array.isArray(content)) {
              prompt = content
                .filter(
                  (c): c is Record<string, unknown> =>
                    typeof c === "object" && c !== null && c.type === "text",
                )
                .map((c) => String(c.text || ""))
                .join(" ");
            }
            prompt = prompt.replace(/\s+/g, " ").trim();
            if (prompt) title = prompt;
          }
        } catch {
          continue;
        }
        if (title && header) break;
      }
    } finally {
      lines.close();
      input.destroy();
    }

    if (!sessionId) {
      sessionId = extractUuidFromFileName(path.basename(filePath));
    }

    if (!sessionId) return null;

    if (!cwd) {
      cwd = normalizeDirectoryName(path.basename(path.dirname(filePath)));
    }

    return {
      filePath,
      sessionId,
      title: title ? truncate(title, 120) : "Pi session",
      directory: cwd,
      time_updated: stat.mtimeMs,
    };
  } catch {
    return null;
  }
}

// Scanning a sessions directory reads up to 200 lines of every session file,
// so cache the last result per process for the CLI's list/lookup/export flow.
let scanCache: { sessionsPath: string; files: PiSessionFile[] } | null = null;

async function scanSessions(sessionsPath: string): Promise<PiSessionFile[]> {
  if (scanCache?.sessionsPath === sessionsPath) {
    return scanCache.files;
  }
  if (!fs.existsSync(sessionsPath)) return [];
  const result: PiSessionFile[] = [];

  for (const dirEntry of fs.readdirSync(sessionsPath, {
    withFileTypes: true,
  })) {
    if (!dirEntry.isDirectory()) continue;
    const projectDir = path.join(sessionsPath, dirEntry.name);
    let projectFiles: string[];
    try {
      projectFiles = fs.readdirSync(projectDir);
    } catch {
      continue;
    }
    for (const file of projectFiles) {
      if (!file.endsWith(".jsonl")) continue;
      const filePath = path.join(projectDir, file);
      const info = await readSessionInfo(filePath);
      if (info) result.push(info);
    }
  }

  scanCache = { sessionsPath, files: result };
  return result;
}

function mapToRow(info: PiSessionFile): SessionRow {
  return {
    id: info.sessionId,
    title: info.title,
    directory: info.directory,
    time_updated: info.time_updated,
  };
}

export async function listSessions(options: SourceOptions): Promise<SessionRow[]> {
  const sessionsPath = getSessionsPath(options);
  const limit = getLimit(options);

  if (!fs.existsSync(sessionsPath)) {
    throw new Error(`Pi sessions directory not found: ${sessionsPath}`);
  }

  const files = await scanSessions(sessionsPath);
  return selectRecentSessions(files.map(mapToRow), limit, options.directory);
}

export async function findSessionById(
  idOrSuffix: string,
  options: SourceOptions,
): Promise<SessionRow> {
  const sessionsPath = getSessionsPath(options);

  if (!fs.existsSync(sessionsPath)) {
    throw new Error(`Pi sessions directory not found: ${sessionsPath}`);
  }

  if (!idOrSuffix) {
    throw new Error(`Pi session not found: ${idOrSuffix}`);
  }

  const files = await scanSessions(sessionsPath);
  const exact = files.find((f) => f.sessionId === idOrSuffix);
  if (exact) return mapToRow(exact);

  const matches = files.filter((f) => f.sessionId.endsWith(idOrSuffix));
  if (matches.length === 1) return mapToRow(matches[0]!);

  if (matches.length > 1) {
    throw new Error(`Ambiguous suffix "${idOrSuffix}" matches ${matches.length} Pi sessions.`);
  }

  throw new Error(`Pi session not found: ${idOrSuffix}`);
}

export async function exportSessionToFile(
  id: string,
  outputPath: string,
  options: SourceOptions,
): Promise<string> {
  const sessionsPath = getSessionsPath(options);

  if (!fs.existsSync(sessionsPath)) {
    throw new Error(`Pi sessions directory not found: ${sessionsPath}`);
  }

  const files = await scanSessions(sessionsPath);
  const file = files.find((f) => f.sessionId === id);
  if (!file) {
    throw new Error(`Pi session file not found: ${id}`);
  }

  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.copyFileSync(file.filePath, outputPath);
  return outputPath;
}

export const piSource: Source = {
  name: "pi",
  label: "Pi",
  listSessions,
  findSessionById,
  exportSessionToFile,
};
