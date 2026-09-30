import { createSqliteSessionSource } from "./sqlite.js";
import type { SessionRow, Source } from "./types.js";

function normalizeRow(row: SessionRow): SessionRow {
  return {
    ...row,
    title: row.title || "Untitled session",
  };
}

export const opencode2Source: Source = createSqliteSessionSource({
  name: "opencode2",
  label: "OpenCode V2",
  table: "session_v2",
  // V2 also links forked sessions to their origin via fork_session_id.
  childWhere: "parent_id = $parentId OR fork_session_id = $parentId",
  // V2 is now installed as opencode; exports live under the session command.
  exportCommand: (id) => ["opencode", "session", "export", id],
  normalizeRow,
});
