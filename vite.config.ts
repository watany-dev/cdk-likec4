import { defineConfig } from "vite-plus";
import { BaseSequencer } from "vitest/node";
import type { TestSpecification } from "vitest/node";

// Stryker のテストランナー（STRYKER_MUTATOR_WORKER がある）では、安いテストファイルを先に回す。
// static mutant（モジュール読み込み時に評価される表の mutant。registry.ts はほぼすべて）は mutant ごとに
// 全テストを回し、最初に落ちたテストで打ち切られる。既定の順序（大きいファイル・遅いファイルが先）では、
// 単体テストだけが落とせる mutant が PBT の後まで待たされ、4並列の負荷で Stryker の時間切れにかかっていた。
// ゴールデンテスト（全 fixture の出力をバイト単位で比べる）→ ほかの単体テスト → PBT の順にする。
const strykerRank = (file: TestSpecification) =>
  file.moduleId.endsWith("/tests/golden.test.ts")
    ? 0
    : file.moduleId.endsWith(".pbt.test.ts")
      ? 2
      : 1;
class StrykerSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    return sorted.toSorted((a, b) => strykerRank(a) - strykerRank(b));
  }
}

const generated = [
  "node_modules/**",
  "formal/node_modules/**",
  "cdk.out/**",
  "dist/**",
  "lib/**",
  "coverage/**",
  "reports/**",
  "diagrams/**",
  ".cache/**",
  ".stryker-tmp/**",
];

export default defineConfig({
  root: "web",
  build: { outDir: "../dist", emptyOutDir: true },
  test: {
    root: ".",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/setup.ts"],
    globalSetup: ["./tests/global-setup.ts"],
    // Deep PBT runs synthesize once per case; scale their budget with FC_RUNS.
    testTimeout: 30000 * Math.max(1, Number(process.env.FC_RUNS ?? 100) / 100),
    maxWorkers: 2,
    ...(process.env.STRYKER_MUTATOR_WORKER === undefined
      ? {}
      : { sequence: { sequencer: StrykerSequencer } }),
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      thresholds: { lines: 95, statements: 95, functions: 95, branches: 95 },
      reporter: ["text", "html", "json-summary"],
    },
  },
  lint: {
    ignorePatterns: generated,
    env: { node: true },
    options: { typeAware: true, typeCheck: true },
    rules: { "typescript/no-explicit-any": "error", "no-var": "error" },
    overrides: [
      {
        // src/core は I/O なしで決定的にする（AGENTS.md）。node: は node:crypto（logical-id.ts の hash）だけを許す。
        // no-restricted-imports の regex は先読みを受け付けないので、group の否定で node:crypto を通す。
        files: ["src/core/**/*.ts"],
        rules: {
          "no-console": "error",
          "no-restricted-imports": [
            "error",
            { patterns: [{ group: ["node:*", "!node:crypto"] }, { group: ["**/cli/**"] }] },
          ],
          "no-restricted-globals": ["error", "process", "Date", "performance"],
          "no-restricted-properties": ["error", { object: "Math", property: "random" }],
        },
      },
    ],
  },
  fmt: {
    ignorePatterns: [...generated, "**/package-lock.json", "formal/src/*.tla", "formal/src/*.cfg"],
  },
});
