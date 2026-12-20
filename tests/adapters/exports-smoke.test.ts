import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

describe("package exports & hexagonal boundary smoke check", () => {
  test("package.json declares zero runtime dependencies and valid subpath exports", async () => {
    const pkgRaw = await readFile(join(ROOT, "package.json"), "utf8");
    const pkg = JSON.parse(pkgRaw) as {
      name: string;
      dependencies?: Record<string, string>;
      exports: Record<string, { types: string; import: string }>;
    };

    expect(pkg.name).toBe("@sayedhfatimi/cairn");
    expect(pkg.dependencies).toBeUndefined();

    const expectedSubpaths = [
      ".",
      "./core",
      "./adapters/memory",
      "./adapters/jsonl",
      "./adapters/sqlite",
      "./adapters/anthropic",
      "./adapters/openai",
      "./adapters/openai-chat",
      "./adapters/gemini",
      "./adapters/summarizers",
    ];
    for (const sub of expectedSubpaths) {
      const target = pkg.exports[sub];
      expect(target).toBeDefined();
      expect(target?.import.startsWith("./dist/")).toBe(true);
      expect(target?.types.startsWith("./dist/")).toBe(true);
    }
  });

  test("src/core/** has zero imports from src/adapters/**, node:*, or bun", async () => {
    const coreFiles = await collectTsFiles(join(ROOT, "src/core"));
    expect(coreFiles.length).toBeGreaterThan(10);

    for (const file of coreFiles) {
      const src = await readFile(file, "utf8");
      expect(src).not.toMatch(/from\s+["'][^"']*adapters\//);
      expect(src).not.toMatch(/from\s+["']node:/);
      expect(src).not.toMatch(/from\s+["']bun["']/);
    }
  });
});
