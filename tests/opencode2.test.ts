import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { extractSession } from "../src/extractors/index.js";

test("loadConfig resolves the OpenCode database path on each call", () => {
  const previous = process.env.XDG_DATA_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-config-"));
  try {
    const config = path.join(root, "config.json");
    const missing = path.join(root, "missing.json");
    fs.writeFileSync(config, "{}");
    const fallback = path.join(os.homedir(), ".local/share");
    for (const [value, expectedBase] of [
      [root, root],
      [undefined, fallback],
      ["", fallback],
      ["relative/data", fallback],
    ] as const) {
      if (value === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = value;
      for (const file of [missing, config]) {
        expect(loadConfig(file).picker.databasePath).toBe(
          path.join(expectedBase, "opencode/opencode.db"),
        );
      }
    }

    process.env.XDG_DATA_HOME = root;
    const databasePath = path.join(root, "custom.db");
    fs.writeFileSync(config, JSON.stringify({ picker: { databasePath } }));
    expect(loadConfig(config).picker.databasePath).toBe(databasePath);
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("default source exports V2 sessions using the current opencode CLI", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oc-v2-"));
  try {
    const config = path.join(root, "config.json");
    const dataHome = path.join(root, "data");
    const databasePath = path.join(dataHome, "opencode", "opencode.db");
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    fs.writeFileSync(config, "{}");
    expect(loadConfig(config).extractor).toBe("opencode2");
    expect(loadConfig(path.join(root, "missing.json")).extractor).toBe("opencode2");
    const db = new Database(databasePath);
    try {
      db.run(`CREATE TABLE session_v2 (
        id TEXT, title TEXT, directory TEXT, time_updated INTEGER,
        time_created INTEGER, cost REAL, parent_id TEXT, fork_session_id TEXT
      )`);
      db.run("INSERT INTO session_v2 VALUES (?, ?, ?, 1, 1, 0, NULL, NULL)", [
        "ses_current",
        "Current session",
        root,
      ]);
    } finally {
      db.close();
    }
    // Only the promoted executable and current subcommand are available.
    fs.writeFileSync(
      path.join(root, "opencode"),
      `#!/bin/sh
test "$#" = 3 && test "$1" = session && test "$2" = export && test "$3" = ses_current || exit 42
printf '%s\\n' '{"info":{"id":"ses_current","title":"Current session"},"messages":[{"type":"user","text":"Hello from V2","time":{}}]}'
`,
      { mode: 0o755 },
    );
    const output = path.join(root, "report");
    const result = Bun.spawnSync(
      [
        process.execPath,
        path.resolve(import.meta.dir, "../oc-export.ts"),
        "--config",
        config,
        "--session",
        "ses_current",
        "--output",
        output,
        "--raw",
      ],
      { env: { ...process.env, PATH: root, XDG_DATA_HOME: dataHome }, stdin: "ignore" },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(fs.readFileSync(`${output}.html`, "utf8")).toContain("Hello from V2");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("V2 lifecycle events do not create assistant turns or inflate message counts", () => {
  const { turns, meta } = extractSession({
    info: { id: "ses_events" },
    messages: [
      { type: "idle", time: {} },
      { type: "user", text: "Hello", time: {} },
      { type: "idle", time: {} },
      { type: "assistant", content: [{ type: "text", text: "Hi" }], time: {} },
      { type: "idle", time: {} },
    ],
  });
  expect(turns.map(({ role, content }) => ({ role, content }))).toEqual([
    { role: "user", content: "Hello" },
    { role: "assistant", content: "Hi" },
  ]);
  expect(meta.stats?.totalMessages).toBe(2);
  expect(meta.stats?.assistantMessages).toBe(1);
});
