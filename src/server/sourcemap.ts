/**
 * Source Map v3 resolution for compiled FiveM resource scripts, so stack frames like
 * `@illenium-core/dist/server.js:1234:56` can be annotated with the original TS location.
 * Self-contained (no dependencies): base64 VLQ decoding, linked/inline map discovery,
 * bounded LRU cache with fingerprint-based revalidation for rebuilt resources.
 */

export type ResourceFileLoader = (
  resource: string,
  file: string,
) => string | null | undefined;

export interface SourceLocation {
  /** Compact original path, e.g. `illenium-core/src/server/foo.ts`. */
  source: string;
  /** 1-based original line. */
  line: number;
  /** 1-based original column. */
  column: number;
  name?: string;
}

export interface SourceMapResolverOptions {
  /** Maximum cached files (positive and negative entries). Default 32. */
  maxEntries?: number;
  /** How long a parsed map is trusted before the generated file is re-fingerprinted. Default 1000 ms. */
  revalidateMs?: number;
  /** How long a failed lookup (missing file/map, invalid map) is remembered. Default 5000 ms. */
  negativeTtlMs?: number;
  now?: () => number;
}

interface ParsedMap {
  /** Raw `sources` entries. */
  sources: string[];
  /** Lazily computed compact display paths, parallel to `sources`. */
  display: (string | undefined)[];
  names: string[];
  sourceRoot: string;
  /** Resource-relative path of the map (generated file for inline maps); anchors relative sources. */
  mapPath: string;
  /** Segment index where each generated line starts; length = lineCount + 1. */
  lines: Int32Array;
  /** 5 ints per segment: genColumn, sourceIndex (-1 = unmapped), sourceLine, sourceColumn, nameIndex (-1 = none). */
  segments: Int32Array;
}

interface CacheEntry {
  map: ParsedMap | null;
  fingerprint: string;
  checkedAt: number;
}

const MAX_ANNOTATE_INPUT = 16 * 1024;
const MAX_ANNOTATED_FRAMES = 20;
/**
 * `@resource/path.js:line(:col)`. The trailing lookahead keeps line/column digits from
 * backtracking into partial matches and skips locations that were already annotated.
 */
const FRAME_LOCATION =
  /@([A-Za-z0-9_.-]+)\/([^\s:()[\]'"@]+?\.js):(\d+)(?::(\d+))?(?!\d|:\d| \[)/g;
const MAPPING_URL = /\/\/[#@][ \t]+sourceMappingURL=[ \t]*$/;

const BASE64 = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) {
  BASE64[
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charCodeAt(
      i,
    )
  ] = i;
}

export class SourceMapResolver {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly revalidateMs: number;
  private readonly negativeTtlMs: number;
  private readonly now: () => number;

  constructor(
    private readonly load: ResourceFileLoader,
    options: SourceMapResolverOptions = {},
  ) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 32);
    this.revalidateMs = options.revalidateMs ?? 1000;
    this.negativeTtlMs = options.negativeTtlMs ?? 5000;
    this.now = options.now ?? Date.now;
  }

  /** Drops cached maps for one resource (e.g. on restart) or everything. */
  invalidate(resource?: string): void {
    if (resource === undefined) {
      this.cache.clear();
      return;
    }
    const prefix = `${resource}/`;
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  /**
   * Maps a generated location (1-based line, 1-based V8 column) to its original source.
   * Without a column the first mapped segment on the line is used. Never throws.
   */
  resolve(
    resource: string,
    file: string,
    line: number,
    column?: number,
  ): SourceLocation | null {
    try {
      if (!Number.isInteger(line) || line < 1) return null;
      const map = this.mapFor(resource, normalizeFile(file));
      if (!map) return null;
      const segment = findSegment(map, line - 1, column);
      if (segment < 0) return null;
      const { segments } = map;
      const base = segment * 5;
      const sourceIndex = segments[base + 1]!;
      const location: SourceLocation = {
        source: displaySource(map, resource, sourceIndex),
        line: segments[base + 2]! + 1,
        column: segments[base + 3]! + 1,
      };
      const name = map.names[segments[base + 4]!];
      if (name) location.name = name;
      return location;
    } catch {
      return null;
    }
  }

  /**
   * Appends ` [source:line:col]` after every resolvable `@resource/path.js:line(:col)` in
   * `text`. Only the first 16 KiB and 20 locations are examined. Never throws.
   */
  annotate(text: string): string {
    try {
      if (typeof text !== "string" || !text.includes(".js:")) return text;
      const head =
        text.length > MAX_ANNOTATE_INPUT
          ? text.slice(0, MAX_ANNOTATE_INPUT)
          : text;
      const pattern = new RegExp(FRAME_LOCATION);
      let out = "";
      let last = 0;
      let frames = 0;
      let match: RegExpExecArray | null;
      while (
        frames < MAX_ANNOTATED_FRAMES &&
        (match = pattern.exec(head)) !== null
      ) {
        frames++;
        const [location, resource, file, line, column] = match;
        const resolved = this.resolve(
          resource!,
          file!,
          Number(line),
          column === undefined ? undefined : Number(column),
        );
        if (!resolved) continue;
        const end = match.index + location.length;
        out += `${text.slice(last, end)} [${resolved.source}:${resolved.line}:${resolved.column}]`;
        last = end;
      }
      return last === 0 ? text : out + text.slice(last);
    } catch {
      return text;
    }
  }

  private mapFor(resource: string, file: string): ParsedMap | null {
    const key = `${resource}/${file}`;
    const now = this.now();
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      const ttl = cached.map ? this.revalidateMs : this.negativeTtlMs;
      if (now - cached.checkedAt < ttl) return cached.map;
    }
    const generated = this.read(resource, file);
    const fingerprint = generated === null ? "" : fingerprintOf(generated);
    if (cached?.map && cached.fingerprint === fingerprint) {
      cached.checkedAt = now;
      return cached.map;
    }
    const map =
      generated === null ? null : this.loadMap(resource, file, generated);
    this.cache.delete(key);
    this.cache.set(key, { map, fingerprint, checkedAt: now });
    while (this.cache.size > this.maxEntries) {
      this.cache.delete(this.cache.keys().next().value!);
    }
    return map;
  }

  private loadMap(
    resource: string,
    file: string,
    generated: string,
  ): ParsedMap | null {
    const url = mappingUrl(generated);
    if (url !== null && url.startsWith("data:")) {
      const json = decodeDataUrl(url);
      return json === null ? null : parseMap(json, file);
    }
    const linked = url === null ? null : resolveMapPath(file, url);
    if (linked !== null) {
      const json = this.read(resource, linked);
      if (json !== null) return parseMap(json, linked);
    }
    const sibling = `${file}.map`;
    if (sibling === linked) return null;
    const json = this.read(resource, sibling);
    return json === null ? null : parseMap(json, sibling);
  }

  private read(resource: string, file: string): string | null {
    try {
      const text = this.load(resource, file);
      return typeof text === "string" ? text : null;
    } catch {
      return null;
    }
  }
}

function normalizeFile(file: string): string {
  return file.replace(/\\/g, "/").replace(/^(?:\.?\/)+/, "");
}

/** Cheap content identity: length plus a hash over ~4k sampled chars and the full tail. */
function fingerprintOf(text: string): string {
  const length = text.length;
  const step = Math.max(1, Math.floor(length / 4096));
  let hash = 0x811c9dc5;
  for (let i = 0; i < length; i += step) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  for (let i = Math.max(0, length - 256); i < length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return `${length}:${hash >>> 0}`;
}

/** URL from the last `//# sourceMappingURL=` comment, or null. */
function mappingUrl(generated: string): string | null {
  const marker = "sourceMappingURL=";
  const at = generated.lastIndexOf(marker);
  if (at < 0) return null;
  const lineStart = generated.lastIndexOf("\n", at) + 1;
  if (!MAPPING_URL.test(generated.slice(lineStart, at + marker.length))) {
    return null;
  }
  const match = /^\S+/.exec(generated.slice(at + marker.length));
  return match ? match[0] : null;
}

function decodeDataUrl(url: string): string | null {
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const meta = url.slice(5, comma).toLowerCase();
  if (!meta.startsWith("application/json")) return null;
  const payload = url.slice(comma + 1);
  return meta.endsWith(";base64")
    ? Buffer.from(payload, "base64").toString("utf8")
    : decodeURIComponent(payload);
}

/** Resource-relative map path for a linked URL, or null when it cannot be loaded from the resource. */
function resolveMapPath(file: string, url: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return null;
  let path = url.replace(/[?#].*$/, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep the raw path
  }
  const base = path.startsWith("/") ? "" : directoryOf(file);
  const segments: string[] = [];
  for (const part of `${base}${path}`.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.pop() === undefined) return null;
    } else {
      segments.push(part);
    }
  }
  return segments.length > 0 ? segments.join("/") : null;
}

function directoryOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

function parseMap(json: string, mapPath: string): ParsedMap | null {
  try {
    const raw: unknown = JSON.parse(json.replace(/^\)\]\}'[^\n]*\n/, ""));
    if (typeof raw !== "object" || raw === null) return null;
    const { mappings, sources, names, sourceRoot } = raw as Record<
      string,
      unknown
    >;
    if (typeof mappings !== "string" || !Array.isArray(sources)) return null;
    const strings = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.map((entry) => (typeof entry === "string" ? entry : ""))
        : [];
    return {
      sources: strings(sources),
      display: [],
      names: strings(names),
      sourceRoot: typeof sourceRoot === "string" ? sourceRoot : "",
      mapPath,
      ...decodeMappings(mappings),
    };
  } catch {
    return null;
  }
}

function decodeMappings(mappings: string): {
  lines: Int32Array;
  segments: Int32Array;
} {
  const length = mappings.length;
  let lineCount = 1;
  let segmentBound = 1;
  for (let i = 0; i < length; i++) {
    const code = mappings.charCodeAt(i);
    if (code === 59) {
      lineCount++;
      segmentBound++;
    } else if (code === 44) {
      segmentBound++;
    }
  }
  const lines = new Int32Array(lineCount + 1);
  let segments = new Int32Array(segmentBound * 5);
  const fields = [0, 0, 0, 0, 0];
  let line = 0;
  let count = 0;
  let genColumn = 0;
  let source = 0;
  let sourceLine = 0;
  let sourceColumn = 0;
  let name = 0;
  let i = 0;
  while (i < length) {
    const code = mappings.charCodeAt(i);
    if (code === 59) {
      lines[++line] = count;
      genColumn = 0;
      i++;
      continue;
    }
    if (code === 44) {
      i++;
      continue;
    }
    let fieldCount = 0;
    while (i < length) {
      const next = mappings.charCodeAt(i);
      if (next === 44 || next === 59) break;
      let value = 0;
      let shift = 0;
      let digit: number;
      do {
        if (i >= length || shift > 30) throw new Error("invalid VLQ");
        const char = mappings.charCodeAt(i++);
        digit = char < 128 ? BASE64[char]! : -1;
        if (digit < 0) throw new Error("invalid VLQ");
        value += (digit & 31) * 2 ** shift;
        shift += 5;
      } while (digit & 32);
      const magnitude = Math.floor(value / 2);
      if (fieldCount < 5)
        fields[fieldCount] = value % 2 ? -magnitude : magnitude;
      fieldCount++;
    }
    const base = count * 5;
    genColumn += fields[0]!;
    segments[base] = genColumn;
    if (fieldCount >= 4) {
      source += fields[1]!;
      sourceLine += fields[2]!;
      sourceColumn += fields[3]!;
      segments[base + 1] = source;
      segments[base + 2] = sourceLine;
      segments[base + 3] = sourceColumn;
      segments[base + 4] = fieldCount >= 5 ? (name += fields[4]!) : -1;
    } else {
      segments[base + 1] = -1;
      segments[base + 4] = -1;
    }
    count++;
  }
  lines[line + 1] = count;
  if (count * 5 < segments.length) segments = segments.slice(0, count * 5);
  return { lines: lines.subarray(0, line + 2), segments };
}

/** Segment index for a 0-based generated line and optional 1-based column, or -1. */
function findSegment(map: ParsedMap, line: number, column?: number): number {
  const { lines, segments } = map;
  if (line + 1 >= lines.length) return -1;
  const start = lines[line]!;
  const end = lines[line + 1]!;
  const firstMapped = (): number => {
    for (let i = start; i < end; i++) {
      if (isMapped(map, i)) return i;
    }
    return -1;
  };
  if (column === undefined || !Number.isFinite(column)) return firstMapped();
  const target = column - 1;
  let low = start;
  let high = end - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (segments[mid * 5]! <= target) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  for (let i = found; i >= start; i--) {
    if (isMapped(map, i)) return i;
  }
  return firstMapped();
}

function isMapped(map: ParsedMap, segment: number): boolean {
  const source = map.segments[segment * 5 + 1]!;
  return source >= 0 && source < map.sources.length;
}

function displaySource(
  map: ParsedMap,
  resource: string,
  index: number,
): string {
  const cached = map.display[index];
  if (cached !== undefined) return cached;
  const display = compactSource(
    resource,
    map.mapPath,
    map.sourceRoot,
    map.sources[index] ?? "",
  );
  map.display[index] = display;
  return display;
}

/**
 * Readable original path: relative sources resolve against the map location inside the
 * resource (`illenium-core/src/...`); leading `../` that escape the resource are dropped
 * (`packages/lib/src/...`); `webpack://ns/` prefixes are treated as resource-root relative;
 * absolute paths are cut at the resource directory when present.
 */
function compactSource(
  resource: string,
  mapPath: string,
  sourceRoot: string,
  source: string,
): string {
  let path = source.replace(/\\/g, "/");
  const root = sourceRoot.replace(/\\/g, "/");
  if (root && !hasScheme(path) && !isAbsolute(path)) {
    path = `${root.replace(/\/+$/, "")}/${path}`;
  }
  const webpack = /^webpack:\/\/[^/]*\//i.exec(path);
  if (webpack)
    return normalizePath(`${resource}/${path.slice(webpack[0].length)}`);
  path = path.replace(/^file:\/\/(?:localhost)?/i, "");
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  if (hasScheme(path)) return path.replace(/^[a-z][a-z0-9+.-]*:\/*/i, "");
  if (isAbsolute(path)) {
    const marker = `/${resource}/`;
    const at = path.lastIndexOf(marker);
    return at >= 0 ? normalizePath(path.slice(at + 1)) : path;
  }
  return normalizePath(`${resource}/${directoryOf(mapPath)}${path}`);
}

function hasScheme(path: string): boolean {
  return /^[a-z][a-z0-9+.-]+:\/\//i.test(path);
}

function isAbsolute(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:\//.test(path);
}

function normalizePath(path: string): string {
  const segments: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") segments.pop();
    else segments.push(part);
  }
  return segments.join("/");
}
