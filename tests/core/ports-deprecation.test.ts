/**
 * R2-08 (review 2026-12-22): port members core never calls stay for compatibility but are
 * marked `@deprecated` in their TSDoc, and core really never calls them.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const CORE = join(import.meta.dir, "..", "..", "src", "core");

function source(relative: string): string {
  return readFileSync(join(CORE, relative), "utf8");
}

/** The TSDoc block right before the first line matching `declaration`. */
function docBefore(text: string, declaration: RegExp): string {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => declaration.test(line));
  expect(index).toBeGreaterThan(0);
  const doc: string[] = [];
  for (let i = index - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (!line.startsWith("*") && !line.startsWith("/**")) break;
    doc.unshift(line);
    if (line.startsWith("/**")) break;
  }
  return doc.join("\n");
}

function coreFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory()
      ? coreFiles(path)
      : path.endsWith(".ts")
        ? [path]
        : [];
  });
}

describe("R2-08: port members core never calls are deprecated", () => {
  test.each([
    ["ports/governance.ts", /^\s*presentProposals\?\(/],
    ["ports/governance.ts", /^\s*presentColdCacheAdvisory\?\(/],
    ["ports/governance.ts", /^export type ColdCacheAction\b/],
    ["ports/plan-mirror.ts", /^\s*read\(\)/],
  ])("%s %s carries @deprecated", (file, declaration) => {
    expect(docBefore(source(file), declaration)).toContain("@deprecated");
  });

  test("core calls none of them", () => {
    for (const file of coreFiles(CORE)) {
      const text = readFileSync(file, "utf8");
      expect({ file, calls: /\.presentProposals\?*\.?\(/.test(text) }).toEqual({
        file,
        calls: false,
      });
      expect({
        file,
        calls: /\.presentColdCacheAdvisory\?*\.?\(/.test(text),
      }).toEqual({ file, calls: false });
      expect({ file, calls: /planMirror\??\.read\(/i.test(text) }).toEqual({
        file,
        calls: false,
      });
    }
  });
});
