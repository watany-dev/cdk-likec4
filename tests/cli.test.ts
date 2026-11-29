import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, Stack } from "aws-cdk-lib";
import { Queue } from "aws-cdk-lib/aws-sqs";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { buildApp } from "../fixtures/artifact-store/app.js";
import { main } from "../src/cli/main.js";
import { likec4Elements } from "./likec4.js";

const GOLDEN = "fixtures/artifact-store/expected/model.c4";
const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-cli-"));
  dirs.push(dir);
  return dir;
}
// `cdk synth` turns path metadata on; an in-process App leaves it off.
function synthFixture(outdir: string): void {
  buildApp({ outdir, context: { "aws:cdk:enable-path-metadata": true } }).synth();
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runIn(cwd: string, ...argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = main(argv, {
    cwd,
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
  });
  return { code, stdout, stderr };
}
const run = (...argv: string[]) => runIn(process.cwd(), ...argv);

function synth(build: (app: App) => void, context: Record<string, unknown> = {}): string {
  const outdir = tempDir();
  const app = new App({
    outdir,
    analyticsReporting: false,
    context: { "aws:cdk:enable-path-metadata": true, ...context },
  });
  build(app);
  app.synth();
  return outdir;
}

describe("cdk-likec4 gen", () => {
  it("reproduces the committed golden model.c4 for the artifact-store fixture byte for byte", () => {
    const assembly = tempDir();
    synthFixture(assembly);
    const out = join(tempDir(), "nested", "generated");
    const result = run("gen", "--assembly", assembly, "--out", out);
    expect(result).toEqual({ code: 0, stdout: `wrote ${join(out, "model.c4")}\n`, stderr: "" });
    expect(readFileSync(join(out, "model.c4"), "utf8")).toBe(readFileSync(GOLDEN, "utf8"));
  });

  it("writes a golden that LikeC4 validates, with one element per L2 and no stack parameters", async () => {
    const elements = await likec4Elements(readFileSync(GOLDEN, "utf8"));
    expect(elements.map((e) => [e.id, e.kind, e.metadata])).toEqual([
      ["cdkLikec4Sample", "module", { cdkPath: "CdkLikec4Sample" }],
      ["cdkLikec4Sample.artifacts", "construct", { cdkPath: "CdkLikec4Sample/Artifacts" }],
      [
        "cdkLikec4Sample.artifacts.bucket",
        "bucket",
        { cdkPath: "CdkLikec4Sample/Artifacts/Bucket", cfnTypes: "AWS::S3::Bucket" },
      ],
      [
        "cdkLikec4Sample.artifacts.catalog",
        "resource",
        { cdkPath: "CdkLikec4Sample/Artifacts/Catalog", cfnTypes: "AWS::SSM::Parameter" },
      ],
    ]);
  });

  it("resolves paths against the working directory and reads cdk.out by default", () => {
    const dir = tempDir();
    synthFixture(join(dir, "cdk.out"));
    expect(runIn(dir, "gen", "--out", "out")).toEqual({
      code: 0,
      stdout: `wrote ${join("out", "model.c4")}\n`,
      stderr: "",
    });
    expect(readFileSync(join(dir, "out", "model.c4"), "utf8")).toBe(readFileSync(GOLDEN, "utf8"));
  });

  it("exits 2 and explains how to enable path metadata when it is disabled", () => {
    const assembly = synth((app) => new Queue(new Stack(app, "S"), "Q"), {
      "aws:cdk:enable-path-metadata": false,
    });
    const result = run("gen", "--assembly", assembly, "--out", tempDir());
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^cdk-likec4: resource Q\w+ has no Metadata "aws:cdk:path"/);
  });

  it("exits 2 for an assembly with more than one stack", () => {
    const assembly = synth((app) => {
      new Stack(app, "A");
      new Stack(app, "B");
    });
    const result = run("gen", "--assembly", assembly, "--out", tempDir());
    expect(result).toEqual({
      code: 2,
      stdout: "",
      stderr: "cdk-likec4: only a single stack is supported yet, found: A, B\n",
    });
  });

  it("exits 2 for a missing assembly and for invalid JSON", () => {
    const missing = join(tempDir(), "nope");
    expect(run("gen", "--assembly", missing, "--out", tempDir())).toEqual({
      code: 2,
      stdout: "",
      stderr: `cdk-likec4: cannot read ${join(missing, "manifest.json")}; run cdk synth or pass --assembly\n`,
    });
    const broken = tempDir();
    writeFileSync(join(broken, "manifest.json"), "{");
    expect(run("gen", "--assembly", broken, "--out", tempDir()).stderr).toBe(
      `cdk-likec4: ${join(broken, "manifest.json")} is not valid JSON\n`,
    );
  });

  it.each([
    [[], /^cdk-likec4: usage: cdk-likec4 gen/],
    [["check"], /^cdk-likec4: usage: cdk-likec4 gen/],
    [["gen", "extra", "--out", "x"], /^cdk-likec4: usage: cdk-likec4 gen/],
    [
      ["gen"],
      /^cdk-likec4: --out is required\nusage: cdk-likec4 gen \[--assembly <dir>\] --out <dir>\n$/,
    ],
    [
      ["gen", "--out", "x", "--watch"],
      /^cdk-likec4: Unknown option '--watch'.*\nusage: cdk-likec4 gen/s,
    ],
  ])("exits 2 with usage for arguments %j", (argv, stderr) => {
    const result = run(...argv);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(stderr);
  });

  it("does not turn unexpected failures into exit code 2", () => {
    const assembly = tempDir();
    synthFixture(assembly);
    const file = join(tempDir(), "file");
    writeFileSync(file, "");
    expect(() => run("gen", "--assembly", assembly, "--out", file)).toThrow(/EEXIST|ENOTDIR/);
  });
});
