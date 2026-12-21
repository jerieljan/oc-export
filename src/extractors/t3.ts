import { formatTimestamp, parseTimestamp } from "../format.js";
import type { Turn } from "../types.js";
import type { Extractor } from "./types.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  if (value == null) return "";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function htmlReference(value: unknown, depth = 0): Record<string, unknown> | false | undefined {
  if (depth > 8) return;
  if (typeof value === "string") {
    try {
      return htmlReference(JSON.parse(value), depth + 1);
    } catch {
      return;
    }
  }
  if (Array.isArray(value)) {
    let found: Record<string, unknown> | undefined;
    for (const block of value) {
      const ref = htmlReference(block, depth + 1);
      if (ref === false) return false;
      found ??= ref;
    }
    return found;
  }
  if (!isRecord(value)) return;
  if (value.isError || value.is_error || value.error || value._tag === "OrchestratorMcpFailure")
    return false;
  if (isRecord(value.htmlRender)) return value.htmlRender;
  const marker = "\nCommand output:\n";
  const terminal =
    typeof value.output === "string" && value.output.includes(marker)
      ? value.output.slice(value.output.indexOf(marker) + marker.length)
      : undefined;
  return htmlReference(
    (isRecord(value.structuredContent) && Object.keys(value.structuredContent).length
      ? value.structuredContent
      : undefined) ??
      value.content ??
      value.text ??
      terminal,
    depth + 1,
  );
}

export function publishedHtml(item: Record<string, unknown>) {
  if (item.type !== "dynamic_tool" || typeof item.toolName !== "string") return;
  const label = item.toolName.replace(/\s+completed?\s*$/i, "").trim();
  const htmlTool =
    /^(?:(?:mcp[-_]{1,2})?t3[-_ ]?code(?:[-_]direct)?(?:__|[.:/ _-]|\s*·\s*))?html_render$/i;
  if (label !== "execute" && !htmlTool.test(label) && !/^t3-code-.+_html_render$/i.test(label))
    return;
  const ref = htmlReference(item.output);
  if (ref && typeof ref.attachmentId === "string") {
    return {
      id: ref.attachmentId,
      height:
        typeof ref.height === "number" && Number.isFinite(ref.height)
          ? Math.min(2000, Math.max(80, Math.round(ref.height)))
          : undefined,
      title: typeof ref.title === "string" && ref.title.trim() ? ref.title.trim() : "HTML visual",
    };
  }
}

function extractItem(item: Record<string, unknown>, visuals: Record<string, unknown>): Turn {
  const turn: Turn = {
    role: item.type === "user_message" ? "user" : "assistant",
    thinking: [],
    tools: [],
    synthetic: [],
    content: "",
  };
  switch (item.type) {
    case "user_message":
    case "assistant_message": {
      const names = Array.isArray(item.attachments)
        ? item.attachments
            .filter(isRecord)
            .map((a) => text(a.name ?? a.id))
            .filter(Boolean)
        : [];
      turn.content = [text(item.text), ...names.map((name) => `Attachment: ${name}`)]
        .filter(Boolean)
        .join("\n\n");
      break;
    }
    case "reasoning":
      turn.thinking.push(text(item.text));
      break;
    case "system_notice":
    case "proposed_plan":
      turn.header = item.type === "system_notice" ? "System notice" : "Proposed plan";
      turn.content = text(item.message ?? item.markdown);
      break;
    case "dynamic_tool":
    case "command_execution":
    case "subagent": {
      turn.tools.push({
        name: text(item.toolName ?? item.type),
        input: text(item.input ?? item.prompt),
        output: text(item.output ?? item.result ?? item.progress),
      });
      const ref = publishedHtml(item);
      if (ref)
        turn.visual = {
          title: ref.title,
          height: ref.height,
          html:
            Object.hasOwn(visuals, ref.id) && typeof visuals[ref.id] === "string"
              ? (visuals[ref.id] as string)
              : undefined,
        };
      break;
    }
    default:
      turn.extensions = [{ customType: text(item.type), data: text(item) }];
  }
  return turn;
}

export const t3Extractor: Extractor = {
  name: "t3",
  label: "T3 Code V2 thread",
  canExtract: (data) => isRecord(data) && data.format === "oc-export.t3.v1",
  extract(data) {
    if (!isRecord(data) || typeof data.threadId !== "string" || !Array.isArray(data.items))
      throw new Error("Invalid T3 thread export");
    const visuals = isRecord(data.visuals) ? data.visuals : {};
    let userMessages = 0;
    let assistantMessages = 0;
    let reasoningParts = 0;
    let toolParts = 0;
    const turns = data.items.map((item) => {
      if (!isRecord(item) || typeof item.type !== "string")
        throw new Error("Invalid T3 timeline item");
      const turn = extractItem(item, visuals);
      if (item.type === "user_message") userMessages++;
      if (item.type === "assistant_message") assistantMessages++;
      reasoningParts += turn.thinking.length;
      toolParts += turn.tools.length;
      return turn;
    });
    const createdMs = parseTimestamp(
      typeof data.createdAt === "number" || typeof data.createdAt === "string"
        ? data.createdAt
        : undefined,
    );
    const updatedMs = parseTimestamp(
      typeof data.updatedAt === "number" || typeof data.updatedAt === "string"
        ? data.updatedAt
        : undefined,
    );
    return {
      meta: {
        sessionId: data.threadId,
        title: text(data.title) || data.threadId,
        created: formatTimestamp(createdMs),
        updated: formatTimestamp(updatedMs),
        stats: {
          createdMs,
          updatedMs,
          userMessages,
          assistantMessages,
          reasoningParts,
          toolParts,
          totalMessages: userMessages + assistantMessages,
        },
        parentSessionId: typeof data.parentId === "string" ? data.parentId : undefined,
      },
      turns,
    };
  },
};
