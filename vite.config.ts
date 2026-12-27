import { builtinModules } from "node:module";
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
    plugins: ["unicorn", "typescript", "oxc", "vitest", "import"],
    rules: {
      "typescript/no-explicit-any": "error",
      "no-var": "error",
      "vitest/no-focused-tests": "error",
      "vitest/no-disabled-tests": "error",
      "vitest/no-commented-out-tests": "error",
      "vitest/no-identical-title": "error",
      "typescript/ban-ts-comment": "error",
      eqeqeq: "error",
      "typescript/switch-exhaustiveness-check": "error",
      // fast-check 5 の fc.assert は常に Promise を返す。await を忘れると失敗しても緑になるので lint で止める。
      "typescript/no-floating-promises": "error",
      "typescript/no-misused-promises": "error",
      "typescript/only-throw-error": "error",
      "import/no-cycle": "error",
      // vitest プラグインを入れると correctness の次の5つも有効になるが、このリポジトリのテストとは合わない。
      // PBT は生成した入力の場合分けの中で expect する。expect の第2引数（失敗時のメッセージ）は Vitest の仕様。
      // fc.assert だけのテスト、tests/output-contract.ts の共有の検査関数、メッセージを問わない toThrow もある。
      "vitest/no-conditional-expect": "off",
      "vitest/valid-expect": "off",
      "vitest/expect-expect": "off",
      "vitest/no-standalone-expect": "off",
      "vitest/require-to-throw-message": "off",
    },
    // 生成器にだけかける。tests と scripts の `!` は、値がなければその場で落ちてよい箇所にある。
    overrides: [
      {
        files: ["src/**/*.ts"],
        rules: {
          "typescript/no-non-null-assertion": "error",
          "typescript/no-unsafe-argument": "error",
          "typescript/no-unsafe-assignment": "error",
          "typescript/no-unsafe-member-access": "error",
          "typescript/no-unsafe-call": "error",
          "typescript/no-unsafe-return": "error",
          // 型を狭める `as` を禁じる。必ずある値は src/core/must.ts の must() で取り出す。
          "typescript/no-unsafe-type-assertion": "error",
        },
      },
      {
        // src/core は I/O なしで決定的にする（AGENTS.md）。Node の組み込みモジュールは node:crypto の createHash
        // （logical-id.ts の hash）だけを許す。node: の有無とサブパス（node:fs/promises）の両方を塞ぐ。
        files: ["src/core/**/*.ts"],
        rules: {
          "no-console": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: [{ name: "node:crypto", allowImportNames: ["createHash"] }],
              patterns: [
                { group: ["node:*", "node:*/**", "!node:crypto"] },
                { regex: `^(${builtinModules.join("|")})(/|$)` },
                { group: ["**/cli/**"] },
              ],
            },
          ],
          "no-restricted-globals": [
            "error",
            "globalThis",
            "process",
            "Date",
            "performance",
            "fetch",
            "crypto",
          ],
          "no-restricted-properties": ["error", { object: "Math", property: "random" }],
        },
      },
    ],
  },
  fmt: {
    ignorePatterns: [...generated, "**/package-lock.json", "formal/src/*.tla", "formal/src/*.cfg"],
  },
});
