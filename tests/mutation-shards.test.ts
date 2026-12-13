import { readdirSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
// @ts-expect-error The shard helper is deliberately plain ESM for direct Node execution in CI.
import { SHARDS, mergeReports, shardFiles, tally } from "../scripts/mutation-shards.mjs";

const src = readdirSync("src", { recursive: true })
  .map(String)
  .filter((file) => file.endsWith(".ts"))
  .map((file) => `src/${file.split("\\").join("/")}`)
  .sort();

describe("mutation shards", () => {
  it("assign every src file to exactly one shard", () => {
    const assigned: string[] = SHARDS.flatMap((_: unknown, index: number) =>
      shardFiles(src, index),
    );
    expect([...assigned].sort()).toEqual(src);
  });
  it("put unlisted files in the last shard and reject bad input", () => {
    const last = SHARDS.length - 1;
    expect(shardFiles([...src, "src/core/new.ts"], last)).toContain("src/core/new.ts");
    expect(() => shardFiles(src, SHARDS.length)).toThrow(/shard must be/);
    expect(() => shardFiles(src, -1)).toThrow(/shard must be/);
    expect(() =>
      shardFiles(
        src.filter((file) => file !== "src/core/registry.ts"),
        0,
      ),
    ).toThrow(/missing files/);
  });
  it("matches the mutation.yml matrix", async () => {
    const { readFileSync } = await import("node:fs");
    const workflow = readFileSync(".github/workflows/mutation.yml", "utf8");
    const shards = SHARDS.map((_: unknown, index: number) => index).join(", ");
    expect(workflow).toContain(`shard: [${shards}]`);
  });
});

describe("mutation report merge", () => {
  const mutants = (...status: string[]) => status.map((s) => ({ status: s }));
  it("scores like Stryker", () => {
    expect(
      tally(mutants("Killed", "Timeout", "Survived", "NoCoverage", "Ignored", "CompileError")),
    ).toEqual({ detected: 2, undetected: 2, score: 50 });
    expect(tally([]).score).toBe(100);
    expect(() => tally(mutants("Pending"))).toThrow(/unfinished/);
  });
  it("merges shard reports and rejects missing or overlapping shards", () => {
    const a = { schemaVersion: "2", files: { "src/b.ts": { mutants: [] } } };
    const b = { schemaVersion: "2", files: { "src/a.ts": { mutants: [] } } };
    expect(Object.keys(mergeReports([a, b], 2).files)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(() => mergeReports([a], 2)).toThrow(/expected 2/);
    expect(() => mergeReports([a, a], 2)).toThrow(/two shards/);
  });
});
