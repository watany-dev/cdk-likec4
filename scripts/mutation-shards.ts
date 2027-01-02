import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// mutation.yml の report job が npm ci なしの `node` で直接実行するので、import は Node の組み込みだけにする。
// mutation.yml の matrix で src を分ける表。mutant 数（2026-12-14 時点、計6897）がほぼ均等になるように並べる。
// 表にないファイルは最後の shard に入るので、src にファイルを足しても測り漏れない。
// shard を足し引きしたら mutation.yml の matrix.shard も揃える（merge が数の違いを検出する）。
export const SHARDS: readonly (readonly string[])[] = [
  ["src/core/registry.ts"],
  [
    "src/core/emit.ts",
    "src/core/emit-deployment.ts",
    "src/core/emit-shared.ts",
    "src/core/emit-views.ts",
  ],
  ["src/core/infer-iam.ts"],
  ["src/core/config.ts", "src/core/names.ts", "src/core/fold.ts", "src/core/infer-events.ts"],
  ["src/core/attach.ts", "src/core/infer-ends.ts", "src/core/infer-network.ts"],
  [
    "src/core/infer-placement.ts",
    "src/core/infer-refs.ts",
    "src/core/kms-alias.ts",
    "src/core/cfn-values.ts",
    "src/core/infer-integrations.ts",
  ],
  ["src/core/explain.ts", "src/core/nearest.ts", "src/core/one-line.ts", "src/cli/read-model.ts"],
  ["src/core/index.ts", "src/core/unspecific.ts", "src/cli/load.ts", "src/cli/write.ts"],
  ["src/core/assembly.ts", "src/core/infer-metrics.ts", "src/core/ir.ts", "src/core/mask.ts"],
  ["src/core/extract.ts", "src/cli/main.ts", "src/cli/load-config.ts", "src/core/diff.ts"],
  [
    "src/core/naming.ts",
    "src/core/infer-deploy.ts",
    "src/core/internals.ts",
    "src/core/compare.ts",
    "src/core/iam-actions.ts",
    "src/index.ts",
  ],
  [
    "src/core/internal.ts",
    "src/core/cross-stack.ts",
    "src/core/custom-resources.ts",
    "src/cli/validate-workspace.ts",
    "src/core/errors.ts",
  ],
];

/** The parts of Stryker's mutation.json that this script reads; the rest is passed through. */
interface Mutant {
  readonly status: string;
}
interface FileReport {
  readonly mutants: readonly Mutant[];
}
interface MutationReport {
  readonly files: Readonly<Record<string, FileReport>>;
}
interface Tally {
  readonly detected: number;
  readonly undetected: number;
  readonly score: number;
}

const UNDETECTED = new Set(["Survived", "NoCoverage"]);
const DETECTED = new Set(["Killed", "Timeout"]);
const INVALID = new Set(["CompileError", "RuntimeError", "Ignored"]);

export function shardFiles(srcFiles: readonly string[], index: number): readonly string[] {
  const shard = SHARDS[index];
  if (shard === undefined) throw new Error(`shard must be 0..${SHARDS.length - 1}: ${index}`);
  const listed = SHARDS.flat();
  const unknown = listed.filter((file) => !srcFiles.includes(file));
  if (unknown.length) throw new Error(`SHARDS lists missing files: ${unknown.join(", ")}`);
  if (index < SHARDS.length - 1) return shard;
  return [...shard, ...srcFiles.filter((file) => !listed.includes(file))];
}

// Stryker と同じ数え方: (Killed + Timeout) / (CompileError・RuntimeError・Ignored を除いた全 mutant)
export function tally(mutants: readonly Mutant[]): Tally {
  const counts = { detected: 0, undetected: 0 };
  for (const { status } of mutants) {
    if (DETECTED.has(status)) counts.detected++;
    else if (UNDETECTED.has(status)) counts.undetected++;
    else if (!INVALID.has(status)) throw new Error(`unfinished mutant status: ${status}`);
  }
  const valid = counts.detected + counts.undetected;
  return { ...counts, score: valid === 0 ? 100 : (counts.detected / valid) * 100 };
}

export function mergeReports(
  reports: readonly MutationReport[],
  shardCount: number,
): MutationReport {
  if (reports.length !== shardCount)
    throw new Error(`expected ${shardCount} shard reports, got ${reports.length}`);
  const files: Record<string, FileReport> = {};
  for (const report of reports) {
    for (const [name, file] of Object.entries(report.files)) {
      if (files[name]) throw new Error(`file reported by two shards: ${name}`);
      files[name] = file;
    }
  }
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
  return { ...reports[0], files: sorted };
}

function listSrc(): string[] {
  return readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => `src/${file.split("\\").join("/")}`)
    .sort();
}

function readReports(dir: string): MutationReport[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith("mutation.json"))
    .sort()
    .map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")) as MutationReport);
}

function main([command, arg]: readonly string[]): number {
  if (command === "files") {
    console.log(shardFiles(listSrc(), Number(arg)).join(","));
    return 0;
  }
  if (command === "merge" && arg !== undefined) {
    const merged = mergeReports(readReports(arg), SHARDS.length);
    const missing = listSrc().filter((file) => !merged.files[file]);
    if (missing.length) throw new Error(`files missing from reports: ${missing.join(", ")}`);
    writeFileSync(join(arg, "mutation.json"), `${JSON.stringify(merged)}\n`);
    const { thresholds } = JSON.parse(readFileSync("stryker.config.json", "utf8")) as {
      thresholds: { break: number };
    };
    const row = (label: string, { score, undetected }: Tally) =>
      `${score.toFixed(2).padStart(6)}  ${String(undetected).padStart(4)}  ${label}`;
    for (const [name, file] of Object.entries(merged.files))
      console.log(row(name, tally(file.mutants)));
    const total = tally(Object.values(merged.files).flatMap((file) => file.mutants));
    console.log(
      `${total.score.toFixed(2).padStart(6)}  ${String(total.undetected).padStart(4)}  All files`,
    );
    if (total.score < thresholds.break) {
      console.error(`mutation score ${total.score.toFixed(2)} < break ${thresholds.break}`);
      return 1;
    }
    return 0;
  }
  throw new Error("usage: node scripts/mutation-shards.ts files <shard> | merge <dir>");
}

if (process.argv[1]?.endsWith("mutation-shards.ts")) process.exitCode = main(process.argv.slice(2));
