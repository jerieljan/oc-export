import fs from "node:fs";
import path from "node:path";
import type { ResolvedConfig } from "../config.js";
import { openDatabase } from "../db.js";

export function codexStatePath(config: ResolvedConfig["codex"]): string {
  return path.resolve(config.sqliteHome ?? path.dirname(config.sessionsPath), "state_5.sqlite");
}

export interface ThreadMetadata {
  id: string;
  name: string | null;
  updated_at: number | null;
}

export async function readThreadMetadata(file: string): Promise<Map<string, ThreadMetadata>> {
  const threads = new Map<string, ThreadMetadata>();
  if (!fs.existsSync(file)) return threads;
  const db = await openDatabase(file);
  try {
    const columns = db.prepare("PRAGMA table_info(threads)").all() as { name: string }[];
    const has = (name: string) => columns.some((column) => column.name === name);
    if (!has("id") || !has("updated_at")) return threads;
    // Paginated threads have a separate display name. Older threads use title.
    const legacyTitle = has("title") ? "NULLIF(trim(title), '')" : "NULL";
    const currentName = has("name") ? "NULLIF(trim(name), '')" : "NULL";
    const name = has("history_mode")
      ? `CASE WHEN history_mode = 'legacy' THEN ${legacyTitle} ELSE ${currentName} END`
      : has("name")
        ? currentName
        : legacyTitle;
    const updated = has("updated_at_ms")
      ? "COALESCE(updated_at_ms, updated_at * 1000)"
      : "updated_at * 1000";
    for (const row of db
      .prepare(`SELECT id, ${name} AS name, ${updated} AS updated_at FROM threads`)
      .all() as ThreadMetadata[]) {
      if (
        typeof row.updated_at !== "number" ||
        !Number.isFinite(row.updated_at) ||
        row.updated_at <= 0
      ) {
        row.updated_at = null;
      }
      threads.set(row.id, row);
    }
  } finally {
    db.close();
  }
  return threads;
}
