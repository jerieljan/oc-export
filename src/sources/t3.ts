import fs from "node:fs";
import path from "node:path";
import { type Database, openDatabase } from "../db.js";
import { isRecord, publishedHtml } from "../extractors/t3.js";
import { selectRecentSessions } from "./session-list.js";
import type { SessionRow, Source, SourceOptions } from "./types.js";

// The directory belongs to the checkout when a thread has its own worktree.
const ALL_THREADS = `SELECT t.thread_id AS id, t.title,
  coalesce(nullif(json_extract(t.payload_json, '$.worktreePath'), ''), p.workspace_root, '') AS directory,
  t.created_at, t.updated_at, t.archived_at AS time_archived,
  json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_id,
  json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship,
  json_extract(t.payload_json, '$.forkedFrom.threadId') AS fork_session_id,
  CASE WHEN json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
    THEN json_extract(t.payload_json, '$.forkedFrom.runId') END AS fork_run_id,
  json_extract(t.payload_json, '$.lineage.sideChat') AS side_chat,
  json_extract(t.payload_json, '$.historyOrigin') AS history_origin
  FROM orchestration_v2_projection_threads t
  LEFT JOIN projection_projects p ON p.project_id = t.project_id`;

export const T3_THREADS = `${ALL_THREADS} WHERE t.deleted_at IS NULL`;

interface Thread {
  id: string;
  title: string;
  directory: string;
  created_at: string;
  updated_at: string;
  parent_id: string | null;
  fork_session_id: string | null;
  fork_run_id: string | null;
  side_chat: number | null;
  history_origin: string | null;
}

function session(row: Thread): SessionRow {
  return {
    id: row.id,
    title: row.title || row.id,
    directory: row.directory,
    time_updated: Date.parse(row.updated_at) || 0,
  };
}

async function read<T>(options: SourceOptions, operation: (db: Database) => T): Promise<T> {
  const file = options.config.t3.databasePath;
  if (!fs.existsSync(file)) throw new Error(`T3 Code database not found: ${file}`);
  const db = await openDatabase(file);
  try {
    return operation(db);
  } finally {
    db.close();
  }
}

function thread(db: Database, id: string): Thread {
  const exact = db.prepare(`SELECT * FROM (${T3_THREADS}) WHERE id = $id`).get({ $id: id });
  if (exact) return exact as Thread;
  const matches = db
    .prepare(`SELECT * FROM (${T3_THREADS}) WHERE substr(id,-8) = $id`)
    .all({ $id: id }) as Thread[];
  if (matches.length > 1)
    throw new Error(`Ambiguous suffix "${id}" matches ${matches.length} sessions.`);
  if (!matches[0]) throw new Error(`Session not found: ${id}`);
  return matches[0];
}

// Only resolve T3-generated attachment names within this thread's attachment directory.
function readVisual(directory: string, threadId: string, id: string): string | undefined {
  const segment = threadId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 80)
    .replace(/[-_]+$/g, "");
  const prefix = segment === "pending" ? "_pending" : segment;
  if (
    !prefix ||
    !id.toLowerCase().startsWith(`${prefix}-`) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?:-html)?$/i.test(id.slice(prefix.length + 1))
  )
    return;
  const file = path.join(directory, `${id}.html`);
  try {
    if (fs.lstatSync(directory).isSymbolicLink() || !fs.lstatSync(file).isFile()) return;
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = fs.fstatSync(fd);
      if (stat.isFile() && stat.size <= 25 * 1024 * 1024) return fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (
      !["ENOENT", "ELOOP", "ENOTDIR", "EISDIR"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error;
  }
}

// V2 can migrate a thread's shell before it copies the full V1 transcript.
// Read the original messages when that migration is pending, even with T3 closed.
function pendingLegacyMessages(db: Database, row: Thread): Record<string, unknown>[] | undefined {
  if (row.history_origin !== "v1_import") return;
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('orchestration_v2_legacy_imports', 'projection_thread_messages')",
    )
    .all();
  if (tables.length !== 2) return;
  const pending = db
    .prepare(
      "SELECT 1 FROM orchestration_v2_legacy_imports WHERE thread_id = $id AND transcript_imported_at IS NULL",
    )
    .get({ $id: row.id });
  if (!pending) return;
  const messages = db
    .prepare(`SELECT message_id, role, text,
      CASE WHEN json_valid(attachments_json) THEN attachments_json END AS attachments_json,
      CASE WHEN json_valid(context_json) THEN context_json END AS context_json, created_at
    FROM projection_thread_messages WHERE thread_id = $id AND role IN ('user','assistant')
    ORDER BY created_at, message_id`)
    .all({ $id: row.id }) as {
    message_id: string;
    role: string;
    text: string;
    attachments_json: string | null;
    context_json: string | null;
    created_at: string;
  }[];
  return messages.map((message) => ({
    type: `${message.role}_message`,
    messageId: message.message_id,
    threadId: row.id,
    text: message.text,
    attachments: JSON.parse(message.attachments_json ?? "[]"),
    context: JSON.parse(message.context_json ?? "null"),
    startedAt: message.created_at,
  }));
}

// Walk fork boundaries backwards. Each segment only reads the runs that the
// next fork inherited. Later rewinds of the parent do not erase those runs.
function timeline(db: Database, selected: Thread): Record<string, unknown>[] {
  const segments: Record<string, unknown>[][] = [];
  const seen = new Set<string>();
  let current = selected;
  let fork: Thread | undefined;
  while (!seen.has(current.id)) {
    seen.add(current.id);
    const params: Record<string, unknown> = { $id: current.id };
    let membership = "r.status IS NOT 'rolled_back'";
    if (fork) {
      const cutoff = db
        .prepare(
          "SELECT ordinal FROM orchestration_v2_projection_runs WHERE run_id = $run AND thread_id = $id",
        )
        .get({ $run: fork.fork_run_id, $id: current.id }) as { ordinal: number } | undefined;
      if (!cutoff) break;
      // Older V2 databases derive membership from timestamps.
      const hasSnapshot = db
        .prepare(
          "SELECT 1 FROM pragma_table_info('orchestration_v2_projection_threads') WHERE name = 'fork_run_ids_json'",
        )
        .get();
      const snapshot = hasSnapshot
        ? (db
            .prepare(
              "SELECT fork_run_ids_json AS ids FROM orchestration_v2_projection_threads WHERE thread_id = $id",
            )
            .get({ $id: fork.id }) as { ids: string | null })
        : null;
      Object.assign(params, {
        $historyOrigin: current.history_origin,
        $snapshot: snapshot?.ids ?? null,
        $cutoff: cutoff.ordinal,
        $created: fork.created_at,
      });
      membership = `($historyOrigin IS 'v1_import' AND i.run_id IS NULL
        OR r.ordinal <= $cutoff
        AND CASE WHEN json_valid($snapshot) AND json_type(CASE WHEN json_valid($snapshot) THEN $snapshot END) = 'array' THEN r.run_id IN (SELECT value FROM json_each($snapshot))
            ELSE NOT coalesce(r.status = 'rolled_back' AND julianday(r.completed_at) < julianday($created), 0) END)`;
    }
    const cancelled = fork
      ? `(r.status IS 'cancelled' OR (r.status IS 'rolled_back' AND EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts a WHERE a.run_id = r.run_id AND a.status = 'cancelled')))`
      : "r.status IS 'cancelled'";
    const rows = db
      .prepare(`SELECT i.payload_json FROM orchestration_v2_projection_turn_items i
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = i.run_id
      WHERE i.thread_id = $id AND (${membership})
      AND NOT (i.type = 'user_message' AND json_extract(i.payload_json,'$.inputIntent') IS 'queued_turn'
        AND (r.status IS 'queued' OR (${cancelled} AND json_extract(r.payload_json,'$.startedAt') IS NULL)))
      AND NOT (i.type = 'run_interrupt_result' AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_run_attempts a WHERE a.run_id = i.run_id
        AND a.root_node_id = i.node_id AND a.status = 'superseded'
      ) AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items stop
        WHERE stop.run_id = i.run_id AND stop.type = 'run_interrupt_request' AND stop.status != 'cancelled'))
      ORDER BY i.ordinal, i.turn_item_id`)
      .all(params) as { payload_json: string }[];
    const items: Record<string, unknown>[] = rows.map(({ payload_json }) => {
      const item: unknown = JSON.parse(payload_json);
      if (!isRecord(item) || typeof item.type !== "string")
        throw new Error("Invalid T3 timeline item");
      return { ...item, threadId: current.id };
    });
    const legacy = pendingLegacyMessages(db, current);
    segments.push(
      legacy
        ? [
            ...legacy,
            ...items.filter((item) => !String(item.id).startsWith("migration:v1:turn-item:")),
          ]
        : items,
    );
    if (current.side_chat || !current.fork_run_id || !current.fork_session_id) break;
    const parent = db
      .prepare(`SELECT * FROM (${ALL_THREADS}) WHERE id = $id`)
      .get({ $id: current.fork_session_id }) as Thread | undefined;
    if (!parent) break;
    fork = current;
    current = parent;
  }
  return segments.reverse().flat();
}

export const t3Source: Source = {
  name: "t3",
  label: "T3 Code",
  listSessions(options) {
    return read(options, (db) =>
      selectRecentSessions(
        (db.prepare(T3_THREADS).all() as Thread[]).map(session),
        options.config.t3.limit,
        options.directory,
      ),
    );
  },
  findSessionById(id, options) {
    return read(options, (db) => session(thread(db, id)));
  },
  findChildSessions(id, options) {
    return read(options, (db) =>
      (
        db
          .prepare(
            `SELECT * FROM (${T3_THREADS}) WHERE parent_id = $id OR fork_session_id = $id ORDER BY created_at, id`,
          )
          .all({ $id: id }) as Thread[]
      ).map(session),
    );
  },
  async exportSessionToFile(id, outputPath, options) {
    const data = await read(options, (db) => {
      // Closing this read-only connection releases the snapshot, including on error.
      db.exec("BEGIN");
      const row = thread(db, id);
      const items = timeline(db, row);
      const directory = path.join(path.dirname(options.config.t3.databasePath), "attachments");
      const visuals: Record<string, string> = {};
      for (const item of items) {
        const ref = publishedHtml(item);
        if (!ref || Object.hasOwn(visuals, ref.id)) continue;
        const html = readVisual(
          directory,
          typeof item.threadId === "string" ? item.threadId : row.id,
          ref.id,
        );
        if (html !== undefined) visuals[ref.id] = html;
      }
      return {
        format: "oc-export.t3.v1",
        threadId: row.id,
        title: row.title,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        parentId: row.parent_id ?? row.fork_session_id,
        items,
        visuals,
      };
    });
    await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.promises.writeFile(outputPath, JSON.stringify(data));
    return outputPath;
  },
};
