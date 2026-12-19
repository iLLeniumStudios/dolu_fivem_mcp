import { z } from "zod";

export const VERSION = "0.1.2";
export const MAX_CODE = 65_536;
export const MAX_RESULT = 131_072;
export const MAX_LOGS = 100;
export const MAX_LOG_PACKET = 25_000;
export const helloSchema = z.object({
  version: z.string().max(32),
  buildId: z.string().min(1).max(128),
  nuiBuildId: z.string().min(1).max(128).nullable(),
  nuiReady: z.boolean(),
});
export const languageSchema = z.enum(["javascript", "lua"]);
export const executionSchema = z.object({
  language: languageSchema,
  code: z.string().min(1).max(MAX_CODE),
  timeoutMs: z.number().int().min(100).max(60_000).default(10_000),
  wait: z.boolean().default(true),
});
export const wireRequestSchema = executionSchema.omit({ wait: true }).extend({
  id: z.string().uuid(),
  buildId: z.string().min(1).max(128).optional(),
});
export const logSchema = z.object({
  level: z.enum(["debug", "info", "warn", "error"]),
  message: z.string().max(4096),
});
export const progressSchema = z
  .object({
    id: z.string().uuid(),
    seq: z.number().int().min(1).max(MAX_LOGS),
    log: logSchema,
  })
  .strict();
export type ProgressLog = z.infer<typeof progressSchema>;
export const outcomeSchema = z.object({
  ok: z.boolean(),
  values: z.array(z.unknown()).max(100),
  error: z.string().max(8192).optional(),
  logs: z.array(logSchema).max(MAX_LOGS),
  durationMs: z.number().finite().nonnegative(),
  /** Some return values were replaced with `{ $type: "truncated", bytes }` placeholders. */
  truncated: z.boolean().optional(),
  /** Number of captured logs omitted from `logs` to fit the transport size limit. */
  droppedLogs: z.number().int().nonnegative().optional(),
});
export type ExecutionInput = z.infer<typeof executionSchema>;
export type WireRequest = z.infer<typeof wireRequestSchema>;
export type Outcome = z.infer<typeof outcomeSchema>;
export type ExecutionLog = z.infer<typeof logSchema>;
export type Target = "server" | "client";

export function events(resource: string) {
  const prefix = `${resource}:mcp:`;
  return {
    hello: `${prefix}hello`,
    execute: `${prefix}execute`,
    cancel: `${prefix}cancel`,
    result: `${prefix}result`,
    log: `${prefix}log`,
    luaExecute: `${prefix}lua:execute`,
    luaCancel: `${prefix}lua:cancel`,
    luaResult: `${prefix}lua:result`,
    luaLog: `${prefix}lua:log`,
  };
}

export function errorMessage(error: unknown): string {
  return (
    error instanceof Error ? (error.stack ?? error.message) : String(error)
  ).slice(0, 8192);
}

// No Node/browser APIs: this module also runs in FiveM's client V8 runtime.
export function sanitize(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
  budget = { remaining: 1000 },
): unknown {
  if (--budget.remaining < 0) return { $type: "max-items" };
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string")
    return value.length > 8192 ? `${value.slice(0, 8192)}[truncated]` : value;
  if (typeof value === "number")
    return Number.isFinite(value)
      ? value
      : { $type: "number", value: String(value) };
  if (value === undefined) return { $type: "undefined" };
  if (typeof value === "bigint")
    return { $type: "bigint", value: String(value) };
  if (typeof value !== "object") return { $type: typeof value };
  if (seen.has(value)) return { $type: "circular" };
  if (depth >= 6) return { $type: "max-depth" };
  seen.add(value);
  try {
    if (value instanceof Error)
      return {
        $type: "error",
        message: value.message,
        stack: value.stack?.slice(0, 8192),
      };
    if (Array.isArray(value)) {
      const result = value
        .slice(0, 100)
        .map((item) => sanitize(item, depth + 1, seen, budget));
      if (value.length > 100)
        result.push({ $type: "truncated", omitted: value.length - 100 });
      return result;
    }
    const result: Record<string, unknown> = Object.create(null);
    const keys = Object.keys(value);
    for (const key of keys.slice(0, 100)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      result[key.slice(0, 256)] =
        descriptor && "value" in descriptor
          ? sanitize(descriptor.value, depth + 1, seen, budget)
          : { $type: "accessor" };
    }
    if (keys.length > 100) result.$truncated = keys.length - 100;
    return result;
  } finally {
    seen.delete(value);
  }
}

export function logText(values: unknown[]): string {
  return values
    .map((value) =>
      typeof value === "string" ? value : JSON.stringify(sanitize(value)),
    )
    .join(" ")
    .slice(0, 4096);
}

/** Exact UTF-8 byte length (lone surrogates count as U+FFFD, 3 bytes). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function listBytes(sizes: number[], count = sizes.length): number {
  let bytes = 2 + Math.max(0, count - 1);
  for (let i = 0; i < count; i++) bytes += sizes[i] ?? 0;
  return bytes;
}

/**
 * Serializes an outcome within MAX_RESULT UTF-8 bytes while preserving
 * `ok`/`error`: logs that do not fit are dropped (counted in `droppedLogs`),
 * then the largest values are replaced with `{ $type: "truncated", bytes }`.
 */
export function encodeOutcome(outcome: Outcome): string {
  const values = outcome.values.map((value) => JSON.stringify(value) ?? "null");
  const logs = outcome.logs.map((log) => JSON.stringify(log));
  const valueSizes = values.map(utf8Length);
  const logSizes = logs.map(utf8Length);
  const meta: Omit<Outcome, "values" | "logs"> = {
    ok: outcome.ok,
    error: outcome.error,
    durationMs: outcome.durationMs,
    truncated: outcome.truncated,
    droppedLogs: outcome.droppedLogs,
  };
  // `{...meta}` without its closing brace, plus `,"values":`, `,"logs":` and `}`.
  const base = () => utf8Length(JSON.stringify(meta)) + 18;
  const assemble = (kept: number) =>
    `${JSON.stringify(meta).slice(0, -1)},"values":[${values.join(",")}],"logs":[${logs.slice(0, kept).join(",")}]}`;
  if (base() + listBytes(valueSizes) + listBytes(logSizes) <= MAX_RESULT)
    return assemble(logs.length);
  const previouslyDropped = outcome.droppedLogs ?? 0;
  // Reserve the widest droppedLogs value while sizing.
  meta.droppedLogs = previouslyDropped + logs.length;
  let valueBytes = listBytes(valueSizes);
  if (base() + valueBytes + 2 > MAX_RESULT) {
    meta.truncated = true;
    const order = valueSizes
      .map((size, index) => ({ size, index }))
      .sort((a, b) => b.size - a.size);
    for (const { size, index } of order) {
      if (base() + valueBytes + 2 <= MAX_RESULT) break;
      const placeholder = JSON.stringify({ $type: "truncated", bytes: size });
      values[index] = placeholder;
      valueSizes[index] = placeholder.length;
      valueBytes += placeholder.length - size;
    }
    if (base() + valueBytes + 2 > MAX_RESULT)
      return JSON.stringify({
        ok: false,
        values: [],
        logs: [],
        error:
          "Result exceeds the transport size limit; return a smaller value.",
        durationMs: outcome.durationMs,
        truncated: true,
        droppedLogs: previouslyDropped + logs.length,
      } satisfies Outcome);
  }
  const available = MAX_RESULT - base() - valueBytes;
  let used = 2;
  let kept = 0;
  for (const size of logSizes) {
    const added = size + (kept > 0 ? 1 : 0);
    if (used + added > available) break;
    used += added;
    kept++;
  }
  const dropped = previouslyDropped + logs.length - kept;
  meta.droppedLogs = dropped > 0 ? dropped : undefined;
  return assemble(kept);
}
