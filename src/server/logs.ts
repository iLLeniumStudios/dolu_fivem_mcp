import type { ExecutionLog } from "../shared/protocol";

/** Stateless test: global/sticky regexes would otherwise skip matches via lastIndex. */
function matches(pattern: RegExp, message: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(message);
}

export interface LogEntry extends ExecutionLog {
  seq: number;
  time: string;
  source: "server" | "client" | "client_console" | "audit";
  channel: string;
  playerId?: number;
  executionId?: string;
}
export interface LogFilter {
  after?: number;
  limit?: number;
  source?: LogEntry["source"];
  contains?: string;
  pattern?: RegExp;
  playerId?: number;
  executionId?: string;
  channel?: string;
  level?: ExecutionLog["level"];
}
// eslint-disable-next-line no-control-regex
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const colorCode = /\^\d/g;
const errorLine =
  /SCRIPT ERROR|Error loading script|Failed to|Uncaught|stack traceback|\[\s*ERROR\s*\]|\berror:/i;
const warnLine = /\bwarn(?:ing)?\b|\[\s*WARN\s*\]/i;

/** Level and display text for a raw FiveM console line (color codes stripped). */
export function classifyConsoleLine(
  channel: string,
  raw: string,
): { level: ExecutionLog["level"]; message: string } {
  const withoutAnsi = raw.replace(ansi, "");
  const message = withoutAnsi.replace(colorCode, "");
  const color = /^\s*\^(\d)/.exec(withoutAnsi)?.[1];
  const text = `${channel} ${message}`;
  if (color === "1" || errorLine.test(text)) return { level: "error", message };
  if (color === "3" || warnLine.test(text)) return { level: "warn", message };
  return { level: "info", message };
}

export class LogBuffer {
  private entries: LogEntry[] = [];
  private sequence = 0;
  constructor(private readonly capacity = 5000) {}
  add(entry: Omit<LogEntry, "seq" | "time">): void {
    const message = entry.message.slice(0, 4096);
    this.entries.push({
      ...entry,
      message,
      seq: ++this.sequence,
      time: new Date().toISOString(),
    });
    if (this.entries.length > this.capacity)
      this.entries.splice(0, this.entries.length - this.capacity);
  }
  read(filter: LogFilter = {}) {
    const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
    const selected = this.entries.filter(
      (entry) =>
        entry.seq > (filter.after ?? 0) &&
        (!filter.source || entry.source === filter.source) &&
        (filter.playerId === undefined || entry.playerId === filter.playerId) &&
        (filter.executionId === undefined ||
          entry.executionId === filter.executionId) &&
        (filter.channel === undefined || entry.channel === filter.channel) &&
        (filter.level === undefined || entry.level === filter.level) &&
        (!filter.contains ||
          entry.message
            .toLowerCase()
            .includes(filter.contains.toLowerCase())) &&
        (!filter.pattern || matches(filter.pattern, entry.message)),
    );
    const lines =
      filter.after === undefined
        ? selected.slice(-limit)
        : selected.slice(0, limit);
    return {
      lines,
      nextCursor: lines.at(-1)?.seq ?? this.sequence,
      oldestCursor: this.entries[0]?.seq ?? this.sequence,
      dropped:
        filter.after !== undefined &&
        filter.after < (this.entries[0]?.seq ?? 1) - 1,
      hasMore: filter.after !== undefined && selected.length > limit,
    };
  }
}
