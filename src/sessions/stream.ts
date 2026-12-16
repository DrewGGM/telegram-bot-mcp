/**
 * Parser for Claude Code's `--output-format stream-json` output (T1.2, ADR-1).
 *
 * The CLI emits newline-delimited JSON, one event per line. The daemon only
 * needs two of them; every other line (system, text blocks, tool results) is
 * skipped:
 *   {"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash",…}]}}
 *   {"type":"result","subtype":"success","result":"…","session_id":"…",
 *                    "is_error":false,"duration_ms":1234}
 *
 * This module isolates the daemon from that format (risk mitigation §2.4): it is
 * pure, total (never throws on garbage), and TDD-covered.
 */

export interface ToolUseEvent {
  type: "tool_use";
  name: string;
  input: Record<string, unknown>;
  id: string;
}
export interface ResultEvent {
  type: "result";
  sessionId?: string;
  text: string;
  isError: boolean;
  durationMs?: number;
}
export type StreamEvent = ToolUseEvent | ResultEvent;

/** Parse one NDJSON line into zero or more normalized events. Never throws. */
export function parseStreamLine(line: string): StreamEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];

  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (typeof obj !== "object" || obj === null) return [];
  const rec = obj as Record<string, any>;

  switch (rec.type) {
    case "assistant": {
      const content = rec.message?.content;
      if (!Array.isArray(content)) return [];
      const out: StreamEvent[] = [];
      for (const block of content) {
        if (block?.type === "tool_use") {
          out.push({
            type: "tool_use",
            name: typeof block.name === "string" ? block.name : "tool",
            input: block.input && typeof block.input === "object" ? block.input : {},
            id: typeof block.id === "string" ? block.id : "",
          });
        }
      }
      return out;
    }

    case "result": {
      const subtype = typeof rec.subtype === "string" ? rec.subtype : "";
      return [
        {
          type: "result",
          ...(typeof rec.session_id === "string" ? { sessionId: rec.session_id } : {}),
          text: typeof rec.result === "string" ? rec.result : "",
          isError: rec.is_error === true || subtype.startsWith("error"),
          ...(typeof rec.duration_ms === "number" ? { durationMs: rec.duration_ms } : {}),
        },
      ];
    }

    default:
      return [];
  }
}

/**
 * Stateful splitter for a byte stream that arrives in arbitrary chunks. `push`
 * returns complete lines seen so far; `flush` yields any trailing partial line
 * once the stream ends.
 */
export function createLineSplitter() {
  let buffer = "";
  return {
    push(chunk: string): string[] {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      return lines;
    },
    flush(): string[] {
      const rest = buffer.trim();
      buffer = "";
      return rest ? [rest] : [];
    },
  };
}

/** One-line human summary of a tool_use event, for display in a topic. */
export function summarizeToolUse(ev: ToolUseEvent): string {
  const input = ev.input;
  const detail =
    (typeof input.command === "string" && input.command) ||
    (typeof input.file_path === "string" && input.file_path) ||
    (typeof input.path === "string" && input.path) ||
    (typeof input.pattern === "string" && input.pattern) ||
    "";
  const shortDetail = detail.length > 120 ? detail.slice(0, 117) + "…" : detail;
  return shortDetail ? `🔧 ${ev.name}: ${shortDetail}` : `🔧 ${ev.name}`;
}
