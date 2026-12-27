import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

// The npm commands a workflow runs, in file order: one-line `run:` values (`- run:` or under
// `- name:`) and each line of a `run: |` block. Arguments after ` -- ` are dropped.
const npmSteps = (yaml: string): string[] => {
  const commands: string[] = [];
  let block: number | undefined;
  for (const line of yaml.split("\n")) {
    const indent = line.length - line.trimStart().length;
    if (block !== undefined && (line.trim() === "" || indent > block)) {
      commands.push(line.trim());
      continue;
    }
    block = undefined;
    const run = /^( *)(?:- )?run: (.+)$/.exec(line);
    if (run?.[2] === undefined) continue;
    if (/^[|>][-+]?$/.test(run[2])) block = run[1]?.length ?? 0;
    else commands.push(run[2]);
  }
  return commands
    .filter((command) => command.startsWith("npm "))
    .map((c) => c.split(" -- ")[0] ?? c);
};

const workflow = (name: string) => readFileSync(`.github/workflows/${name}`, "utf8");
// The text of each job under `jobs:`, keyed by job id.
const jobs = (yaml: string): string[] =>
  (yaml.split(/^jobs:$/m)[1] ?? "").split(/^ {2}[\w-]+:$/m).slice(1);
// The first job of ci.yml runs every check; the platforms job after it repeats a few elsewhere, and
// the last one mutates one file.
const [ciCheck = "", platforms = "", mutationSmoke = ""] = jobs(workflow("ci.yml"));
const { scripts, engines }: { scripts: Record<string, string>; engines: { node: string } } =
  JSON.parse(readFileSync("package.json", "utf8"));
const check = scripts.check?.split(" && ") ?? [];

describe("workflow steps", () => {
  it("read every form of run step", () => {
    const yaml = [
      "    steps:",
      "      - run: npm ci",
      "      - name: Smoke",
      "        run: npm run pack:smoke -- --pack-destination dist",
      "      - name: Many",
      "        run: |",
      "          echo hi",
      "          npm run perf",
      "",
      "          npm test",
      "      - uses: actions/upload-artifact@v7",
    ].join("\n");
    expect(npmSteps(yaml)).toEqual(["npm ci", "npm run pack:smoke", "npm run perf", "npm test"]);
  });
  it("ci.yml runs every command of npm run check, in order", () => {
    const ci = npmSteps(ciCheck);
    const start = ci.indexOf(check[0] ?? "");
    expect(check.length).toBeGreaterThan(1);
    expect(ci.slice(start, start + check.length)).toEqual(check);
  });
  it("ci.yml tests the lowest Node.js of engines, Windows and macOS", () => {
    const lowest = /^>=(\S+) /.exec(engines.node)?.[1];
    const matrix = [...platforms.matchAll(/- os: (\S+)\n +node: (\S+)/g)].map((m) => m.slice(1));
    expect(matrix).toEqual([
      [expect.stringMatching(/^ubuntu-/), lowest],
      [expect.stringMatching(/^windows-/), ".nvmrc"],
      [expect.stringMatching(/^macos-/), ".nvmrc"],
    ]);
    expect(npmSteps(platforms)).toEqual([
      "npm ci",
      "npm exec",
      "npm run synth",
      "npm run pack:smoke",
    ]);
  });
  it("ci.yml mutates one file that exists", () => {
    expect(npmSteps(mutationSmoke)).toEqual(["npm ci", "npm run mutation"]);
    const mutated = /^ +- run: npm run mutation -- .*--mutate (\S+)$/m.exec(mutationSmoke)?.[1];
    expect(mutated).toMatch(/^src\/[\w/-]+\.ts$/);
    expect(existsSync(mutated ?? "")).toBe(true);
  });
  it("release.yml verifies with the ci.yml steps in one job, then publishes", () => {
    const yaml = workflow("release.yml");
    const verify = jobs(yaml)
      .map(npmSteps)
      .filter((steps) => steps.includes("npm run check"));
    expect(verify).toHaveLength(1);
    const steps = (verify[0] ?? []).flatMap((step) => (step === "npm run check" ? check : [step]));
    expect(steps.filter((step) => !step.startsWith("npm publish"))).toEqual(npmSteps(ciCheck));
    expect(npmSteps(yaml).at(-1)).toMatch(/^npm publish /);
  });
});
