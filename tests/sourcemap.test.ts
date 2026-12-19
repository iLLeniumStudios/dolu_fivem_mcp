import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Script } from "node:vm";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SourceMapResolver } from "../src/server/sourcemap";

const RESOURCE = "illenium-core";

const INNER = `export function explode(reason: string): never {
  const message: string = "boom " + reason;
  throw new Error(message);
}
`;
const UTIL = `export function twice(value: number): number {
  return value * 2;
}
`;
const MAIN = `import { explode } from "./inner";
import { twice } from "../../../packages/lib/src/util";

export function run(): number {
  const value: number = twice(21);
  if (value === 42) explode("now");
  return value;
}
run();
`;

let root: string;

async function bundle(
  sourcemap: "linked" | "inline",
  inner = INNER,
): Promise<{ js: string; map?: string }> {
  await writeFile(join(root, RESOURCE, "src/server/inner.ts"), inner);
  const result = await build({
    entryPoints: [join(root, RESOURCE, "src/server/main.ts")],
    outfile: join(root, RESOURCE, "dist/server.js"),
    bundle: true,
    format: "iife",
    platform: "neutral",
    sourcemap,
    write: false,
    logLevel: "silent",
  });
  const js = result.outputFiles.find((file) => file.path.endsWith(".js"))!;
  const map = result.outputFiles.find((file) => file.path.endsWith(".map"));
  return { js: js.text, map: map?.text };
}

/** In-memory `LoadResourceFile` that counts reads. */
function fakeFs(files: Record<string, string>) {
  const reads: string[] = [];
  return {
    files,
    reads,
    load: (resource: string, file: string) => {
      reads.push(`${resource}/${file}`);
      return files[`${resource}/${file}`] ?? null;
    },
  };
}

/** 1-based line/column of the first occurrence of `needle`. */
function locate(text: string, needle: string) {
  const at = text.indexOf(needle);
  expect(at).toBeGreaterThanOrEqual(0);
  const before = text.slice(0, at);
  return {
    line: before.split("\n").length,
    column: at - before.lastIndexOf("\n"),
  };
}

/** Runs the bundle like FiveM does, returning the real V8 stack. */
function runStack(js: string): string {
  try {
    new Script(js, {
      filename: `@${RESOURCE}/dist/server.js`,
    }).runInThisContext();
  } catch (error) {
    return (error as Error).stack ?? "";
  }
  throw new Error("bundle did not throw");
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "sourcemap-test-"));
  const files = {
    [`${RESOURCE}/src/server/main.ts`]: MAIN,
    [`${RESOURCE}/src/server/inner.ts`]: INNER,
    "packages/lib/src/util.ts": UTIL,
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("SourceMapResolver.resolve", () => {
  it("maps a generated throw site back to the original TypeScript line", async () => {
    const { js, map } = await bundle("linked");
    expect(js).toContain("//# sourceMappingURL=server.js.map");
    const fs = fakeFs({
      [`${RESOURCE}/dist/server.js`]: js,
      [`${RESOURCE}/dist/server.js.map`]: map!,
    });
    const resolver = new SourceMapResolver(fs.load);
    const generated = locate(js, "throw new Error");
    const original = locate(INNER, "throw new Error");

    expect(
      resolver.resolve(
        RESOURCE,
        "dist/server.js",
        generated.line,
        generated.column,
      ),
    ).toEqual({
      source: `${RESOURCE}/src/server/inner.ts`,
      line: original.line,
      column: original.column,
    });
    // No column: first mapping on the line.
    expect(
      resolver.resolve(RESOURCE, "dist/server.js", generated.line),
    ).toMatchObject({ source: `${RESOURCE}/src/server/inner.ts`, line: 3 });
    // Sources outside the resource drop their leading `../` segments.
    const util = locate(js, "value * 2");
    expect(
      resolver.resolve(RESOURCE, "dist/server.js", util.line, util.column),
    ).toMatchObject({ source: "packages/lib/src/util.ts", line: 2 });
    expect(resolver.resolve(RESOURCE, "dist/server.js", 99999, 1)).toBeNull();
  });

  it("returns null for missing generated files and missing maps", async () => {
    const { js } = await bundle("linked");
    const fs = fakeFs({ [`${RESOURCE}/dist/server.js`]: js });
    const resolver = new SourceMapResolver(fs.load);
    expect(resolver.resolve(RESOURCE, "dist/server.js", 3, 1)).toBeNull();
    expect(resolver.resolve(RESOURCE, "dist/missing.js", 3, 1)).toBeNull();
    expect(resolver.resolve("other", "dist/server.js", 3, 1)).toBeNull();
  });

  it("falls back to <file>.map when there is no sourceMappingURL comment", async () => {
    const { js, map } = await bundle("linked");
    const fs = fakeFs({
      [`${RESOURCE}/dist/server.js`]: js.replace(
        /\/\/# sourceMappingURL=.*\n?$/,
        "",
      ),
      [`${RESOURCE}/dist/server.js.map`]: map!,
    });
    const generated = locate(js, "throw new Error");
    expect(
      new SourceMapResolver(fs.load).resolve(
        RESOURCE,
        "dist/server.js",
        generated.line,
        generated.column,
      ),
    ).toMatchObject({ source: `${RESOURCE}/src/server/inner.ts`, line: 3 });
  });

  it("decodes inline data: maps", async () => {
    const { js, map } = await bundle("inline");
    expect(map).toBeUndefined();
    expect(js).toContain("sourceMappingURL=data:application/json;base64,");
    const fs = fakeFs({ [`${RESOURCE}/dist/server.js`]: js });
    const generated = locate(js, "throw new Error");
    expect(
      new SourceMapResolver(fs.load).resolve(
        RESOURCE,
        "dist/server.js",
        generated.line,
        generated.column,
      ),
    ).toMatchObject({
      source: `${RESOURCE}/src/server/inner.ts`,
      line: 3,
      column: 3,
    });
    expect(fs.reads).toEqual([`${RESOURCE}/dist/server.js`]);
  });

  it("reloads the map after the generated file changes", async () => {
    const v1 = await bundle("linked");
    const fs = fakeFs({
      [`${RESOURCE}/dist/server.js`]: v1.js,
      [`${RESOURCE}/dist/server.js.map`]: v1.map!,
    });
    let now = 0;
    const resolver = new SourceMapResolver(fs.load, {
      revalidateMs: 1000,
      now: () => now,
    });
    const at1 = locate(v1.js, "throw new Error");
    expect(
      resolver.resolve(RESOURCE, "dist/server.js", at1.line, at1.column),
    ).toMatchObject({ line: 3 });
    expect(fs.reads).toHaveLength(2);

    // Within the revalidation window: no reads at all.
    resolver.resolve(RESOURCE, "dist/server.js", at1.line, at1.column);
    expect(fs.reads).toHaveLength(2);

    // Window elapsed, file unchanged: only the generated file is re-read.
    now = 1500;
    resolver.resolve(RESOURCE, "dist/server.js", at1.line, at1.column);
    expect(fs.reads).toHaveLength(3);

    // Rebuild shifts the throw down three lines.
    const v2 = await bundle(
      "linked",
      INNER.replace("{\n", `{\n${"  reason = reason.trim();\n".repeat(3)}`),
    );
    fs.files[`${RESOURCE}/dist/server.js`] = v2.js;
    fs.files[`${RESOURCE}/dist/server.js.map`] = v2.map!;
    const at2 = locate(v2.js, "throw new Error");
    now = 3000;
    expect(
      resolver.resolve(RESOURCE, "dist/server.js", at2.line, at2.column),
    ).toMatchObject({ source: `${RESOURCE}/src/server/inner.ts`, line: 6 });
    expect(fs.reads).toHaveLength(5);
  });

  it("caches negative lookups briefly and honours invalidate()", async () => {
    const { js, map } = await bundle("linked");
    const fs = fakeFs({ [`${RESOURCE}/dist/server.js`]: js });
    let now = 0;
    const resolver = new SourceMapResolver(fs.load, {
      negativeTtlMs: 5000,
      now: () => now,
    });
    const at = locate(js, "throw new Error");
    expect(
      resolver.resolve(RESOURCE, "dist/server.js", at.line, at.column),
    ).toBeNull();
    const reads = fs.reads.length;

    fs.files[`${RESOURCE}/dist/server.js.map`] = map!;
    expect(
      resolver.resolve(RESOURCE, "dist/server.js", at.line, at.column),
    ).toBeNull();
    expect(fs.reads).toHaveLength(reads);

    resolver.invalidate(RESOURCE);
    expect(
      resolver.resolve(RESOURCE, "dist/server.js", at.line, at.column),
    ).toMatchObject({ line: 3 });

    resolver.invalidate();
    delete fs.files[`${RESOURCE}/dist/server.js.map`];
    expect(
      resolver.resolve(RESOURCE, "dist/server.js", at.line, at.column),
    ).toBeNull();
    now = 6000;
    fs.files[`${RESOURCE}/dist/server.js.map`] = map!;
    expect(
      resolver.resolve(RESOURCE, "dist/server.js", at.line, at.column),
    ).toMatchObject({ line: 3 });
  });

  const realMap =
    "D:/fivem/servers/illenium/resources/[illenium]/illenium-core/dist/server.js";
  it.skipIf(!existsSync(realMap) || !existsSync(`${realMap}.map`))(
    "resolves a line of the real illenium-core bundle",
    () => {
      const load = (_resource: string, file: string) =>
        readFileSync(join(dirname(realMap), "..", file), "utf8");
      const js = load(RESOURCE, "dist/server.js");
      const raw = JSON.parse(load(RESOURCE, "dist/server.js.map")) as {
        sources: string[];
        sourcesContent?: string[];
      };
      const at = locate(js, "refuseStart(issues);");
      const resolved = new SourceMapResolver(load).resolve(
        RESOURCE,
        "dist/server.js",
        at.line,
        at.column,
      );
      expect(resolved).not.toBeNull();
      expect(resolved!.source).not.toMatch(/^\.\.?\//);
      const index = raw.sources.findIndex((source) =>
        source
          .replace(/^(?:\.\.\/)+/, "")
          .endsWith(resolved!.source.replace(/^illenium-core\//, "")),
      );
      expect(index).toBeGreaterThanOrEqual(0);
      const content = raw.sourcesContent?.[index];
      if (content !== undefined) {
        expect(content.split("\n")[resolved!.line - 1]).toContain(
          "refuseStart",
        );
      }
    },
  );
});

describe("SourceMapResolver.annotate", () => {
  async function linkedResolver() {
    const { js, map } = await bundle("linked");
    const fs = fakeFs({
      [`${RESOURCE}/dist/server.js`]: js,
      [`${RESOURCE}/dist/server.js.map`]: map!,
    });
    return { js, fs, resolver: new SourceMapResolver(fs.load) };
  }

  it("annotates a real V8 stack and a FiveM SCRIPT ERROR line", async () => {
    const { js, resolver } = await linkedResolver();
    const stack = runStack(js);
    const throwSite = locate(INNER, "new Error");
    const frame = /@illenium-core\/dist\/server\.js:(\d+):(\d+)/.exec(stack)!;
    expect(frame).not.toBeNull();

    const text = [
      `^1SCRIPT ERROR: @${RESOURCE}/dist/server.js:${frame[1]}: boom now^7`,
      stack,
      "    at citizen:/scripting/v8/main.js:150:17",
    ].join("\n");
    const annotated = resolver.annotate(text);

    expect(annotated).toContain(
      `@${RESOURCE}/dist/server.js:${frame[1]}:${frame[2]} [${RESOURCE}/src/server/inner.ts:${throwSite.line}:${throwSite.column}]`,
    );
    expect(annotated).toMatch(
      new RegExp(
        `^\\^1SCRIPT ERROR: @${RESOURCE}/dist/server\\.js:${frame[1]} \\[${RESOURCE}/src/server/inner\\.ts:3:\\d+\\]: boom now\\^7`,
      ),
    );
    expect(annotated).toMatch(
      /\(@illenium-core\/dist\/server\.js:\d+:\d+ \[illenium-core\/src\/server\/main\.ts:6:\d+\]\)/,
    );
    expect(annotated).toMatch(/at citizen:\/scripting\/v8\/main\.js:150:17$/);
    // Already-annotated text is left as is.
    expect(resolver.annotate(annotated)).toBe(annotated);
  });

  it("leaves text without resolvable frames untouched", async () => {
    const { resolver, fs } = await linkedResolver();
    const plain = "[script:chat] hello world";
    expect(resolver.annotate(plain)).toBe(plain);
    expect(fs.reads).toEqual([]);
    const unresolved =
      "at x (@missing/dist/server.js:10:5)\n    at citizen:/scripting/v8/main.js:1:2";
    expect(resolver.annotate(unresolved)).toBe(unresolved);
  });

  it("caps frames and input size", async () => {
    const { js, resolver } = await linkedResolver();
    const at = locate(js, "throw new Error");
    const frame = `    at f (@${RESOURCE}/dist/server.js:${at.line}:${at.column})`;
    const many = Array.from({ length: 25 }, () => frame).join("\n");
    expect(resolver.annotate(many).match(/ \[illenium-core\//g)).toHaveLength(
      20,
    );

    const padded = `${"x".repeat(17 * 1024)}\n${frame}`;
    expect(resolver.annotate(padded)).toBe(padded);
    const head = `${frame}\n${"x".repeat(17 * 1024)}`;
    const annotated = resolver.annotate(head);
    expect(annotated).toContain("inner.ts:3:3]");
    expect(annotated.endsWith("x".repeat(17 * 1024))).toBe(true);
  });

  it("never throws when the loader fails", () => {
    const resolver = new SourceMapResolver(() => {
      throw new Error("LoadResourceFile exploded");
    });
    const text = `at f (@${RESOURCE}/dist/server.js:1:1)`;
    expect(resolver.annotate(text)).toBe(text);
    expect(new SourceMapResolver(() => "garbage").annotate(text)).toBe(text);
  });
});
