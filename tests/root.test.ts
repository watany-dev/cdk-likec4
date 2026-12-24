import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vite-plus/test";
import { main } from "../src/cli/main.js";
import { assembly, fixCommand } from "./helpers.js";

let dir: string;
let out: string[];
let err: string[];
const io = { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cdk-likec4-root-"));
  out = [];
  err = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const MODEL = join("architecture", "generated", "model.c4");

/** A CDK app folder under `dir`: cdk.json and the synthesized fixture's assembly in `assemblyDir`. */
function fixtureApp(app: string, fixture: string, assemblyDir = "cdk.out"): string {
  const appDir = join(dir, app);
  cpSync(join(inject("assemblies"), fixture), join(appDir, assemblyDir), { recursive: true });
  writeFileSync(join(appDir, "cdk.json"), "{}");
  return appDir;
}

/** A CDK app folder under `dir` whose assembly holds one bucket at `S/B`. */
function bucketApp(app: string): string {
  const assemblyDir = join(dir, app, "cdk.out");
  mkdirSync(assemblyDir, { recursive: true });
  const input = assembly({ B: { type: "AWS::S3::Bucket", path: "B/Resource" } });
  for (const [file, json] of Object.entries(input.files))
    writeFileSync(join(assemblyDir, file), JSON.stringify(json));
  writeFileSync(join(dir, app, "cdk.json"), "{}");
  return join(dir, app);
}

const read = (file: string) => readFileSync(file, "utf8");

describe("cdk-likec4 gen --root", () => {
  it("writes each app's model.c4 beside it, byte for byte what gen writes run in the app", async () => {
    const a = fixtureApp(join("apps", "a"), "artifact-store");
    const b = fixtureApp(join("apps", "nested", "b"), "multi-stack");
    expect(await main(["gen", "--root", "apps"], io, dir)).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual([`a: Wrote ${MODEL}`, `${join("nested", "b")}: Wrote ${MODEL}`]);
    for (const app of [a, b]) {
      expect(
        await main(["gen", "--out", "alone"], { stdout: () => {}, stderr: () => {} }, app),
      ).toBe(0);
      expect(read(join(app, MODEL))).toBe(read(join(app, "alone", "model.c4")));
    }
    expect(read(join(a, MODEL))).not.toBe(read(join(b, MODEL)));
  });

  it("takes -r for --root, and --out relative to each app", async () => {
    const a = fixtureApp("a", "artifact-store");
    expect(await main(["gen", "-r", ".", "--out", "o"], io, dir)).toBe(0);
    expect(out).toEqual([`a: Wrote ${join("o", "model.c4")}`]);
    expect(read(join(a, "o", "model.c4"))).toBe(read("fixtures/artifact-store/expected/model.c4"));
  });

  it("prints lines without a prefix when the root is the app itself", async () => {
    const a = fixtureApp("a", "artifact-store");
    expect(await main(["gen", "--root", "a"], io, dir)).toBe(0);
    expect(out).toEqual([`Wrote ${MODEL}`]);
    expect(existsSync(join(a, MODEL))).toBe(true);
  });

  it("runs an assembly that has no cdk.json beside it in the assembly's own folder", async () => {
    cpSync(join(inject("assemblies"), "artifact-store"), join(dir, "asm", "store"), {
      recursive: true,
    });
    expect(await main(["gen", "--root", "asm"], io, dir)).toBe(0);
    expect(out).toEqual([`store: Wrote ${MODEL}`]);
    expect(read(join(dir, "asm", "store", MODEL))).toBe(
      read("fixtures/artifact-store/expected/model.c4"),
    );
  });

  it("masks an account id in the app's folder at the head of each line", async () => {
    fixtureApp(join("accounts", "123456789012"), "artifact-store");
    expect(await main(["gen", "--root", "."], io, dir)).toBe(0);
    expect(out).toEqual([`${join("accounts", "************")}: Wrote ${MODEL}`]);
    expect([...out, ...err].join("\n")).not.toContain("123456789012");
  });

  it("runs an app whose cdk.json writes the assembly deeper in the folder of cdk.json", async () => {
    const a = fixtureApp("a", "artifact-store", join("build", "cdk.out"));
    writeFileSync(join(a, "cdk.json"), JSON.stringify({ output: "build/cdk.out" }));
    writeFileSync(
      join(a, "cdk-likec4.config.ts"),
      'export default { title: { cdkLikec4Sample: "From the config" } };\n',
    );
    expect(await main(["gen", "--root", "."], io, dir)).toBe(0);
    expect(out).toEqual([`a: Wrote ${MODEL}`]);
    expect(read(join(a, MODEL))).toContain("'From the config'");
    expect(existsSync(join(a, "build", "cdk.out", "architecture"))).toBe(false);
  });

  it("warns of a linked cdk.out beside cdk.json and still runs the other apps", async () => {
    const a = fixtureApp("a", "artifact-store");
    mkdirSync(join(dir, "b"));
    writeFileSync(join(dir, "b", "cdk.json"), "{}");
    symlinkSync(join(a, "cdk.out"), join(dir, "b", "cdk.out"), "dir");
    expect(await main(["gen", "--root", "."], io, dir)).toBe(0);
    expect(err).toEqual([
      expect.stringMatching(/^cdk-likec4: warning: b\/cdk\.out is a symbolic link, /),
    ]);
    expect(out).toEqual([`a: Wrote ${MODEL}`]);
  });

  it("skips a manifest.json that is not JSON deeper than the folder of cdk.json", async () => {
    const a = fixtureApp("a", "artifact-store");
    mkdirSync(join(a, "web", "public"), { recursive: true });
    writeFileSync(join(a, "web", "public", "manifest.json"), "{");
    expect(await main(["gen", "--root", "."], io, dir)).toBe(0);
    expect(out).toEqual([`a: Wrote ${MODEL}`]);
  });

  it("names an assembly that is its own app as . in its errors", async () => {
    mkdirSync(join(dir, "asm", "broken"), { recursive: true });
    writeFileSync(
      join(dir, "asm", "broken", "manifest.json"),
      JSON.stringify({
        version: "55.0.0",
        artifacts: { Tree: { type: "cdk:tree", properties: { file: "tree.json" } } },
      }),
    );
    expect(await main(["gen", "--root", "asm"], io, dir)).toBe(2);
    expect((err[0] as string).split("\n")[0]).toBe(
      "broken: cdk-likec4: error: Cannot read tree.json in the assembly directory . (ENOENT).",
    );
  });

  it("reads each app's own cdk-likec4.config.ts, though the files share a relative path", async () => {
    for (const [app, id] of [
      ["a", "first"],
      ["b", "second"],
    ] as const) {
      writeFileSync(
        join(bucketApp(app), "cdk-likec4.config.ts"),
        `export default { rename: { "S/B": "${id}" } };\n`,
      );
    }
    expect(await main(["gen", "--root", "."], io, dir)).toBe(0);
    expect(err).toEqual([]);
    expect(read(join(dir, "a", MODEL))).toContain("    first = bucket");
    expect(read(join(dir, "b", MODEL))).toContain("    second = bucket");
  });

  it("goes on past a broken app, exits 2 and prefixes each line of the error", async () => {
    bucketApp("a");
    writeFileSync(join(dir, "a", "cdk.out", "S.template.json"), "{");
    const b = fixtureApp("b", "artifact-store");
    expect(await main(["gen", "--root", "."], io, dir)).toBe(2);
    expect(err.length).toBe(1);
    const lines = (err[0] as string).split("\n");
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.startsWith("a: ")).toBe(true);
    expect(lines[0]).toMatch(/^a: cdk-likec4: error: /);
    expect(out).toEqual([`b: Wrote ${MODEL}`]);
    expect(existsSync(join(b, MODEL))).toBe(true);
    expect(existsSync(join(dir, "a", MODEL))).toBe(false);
  });

  it("prefixes the warnings with the app", async () => {
    fixtureApp("a", "artifact-store");
    out = [];
    expect(await main(["gen", "--assembly", join("a", "cdk.out"), "--out", "x"], io, dir)).toBe(0);
    const alone = err;
    err = [];
    expect(await main(["gen", "--root", "."], io, dir)).toBe(0);
    expect(err).toEqual(alone.map((line) => `a: ${line}`));
  });

  it("exits 2 and writes nothing when two assemblies would write the same model.c4", async () => {
    const a = fixtureApp("a", "artifact-store");
    cpSync(join(a, "cdk.out"), join(a, "cdk.out.prod"), { recursive: true });
    fixtureApp("b", "multi-stack");
    expect(await main(["gen", "--root", "."], io, dir)).toBe(2);
    expect(out).toEqual([]);
    expect(err).toEqual([
      `cdk-likec4: error: The cloud assemblies ${join("a", "cdk.out")}, ${join("a", "cdk.out.prod")} ` +
        `would all write ${join("a", MODEL)}.\n` +
        "Fix: Keep one cloud assembly per app under --root, or pass each with --assembly and its own --out.",
    ]);
    expect(existsSync(join(dir, "b", MODEL))).toBe(false);
  });

  it("exits 2 and writes nothing when an absolute --out has every app write one model.c4", async () => {
    fixtureApp("a", "artifact-store");
    fixtureApp("b", "multi-stack");
    const target = join(dir, "shared");
    expect(await main(["gen", "--root", ".", "--out", target], io, dir)).toBe(2);
    expect(err[0]).toContain(`would all write ${join(target, "model.c4")}.`);
    expect(existsSync(target)).toBe(false);
  });

  it("exits 2 and asks for cdk synth when the root holds no cloud assembly", async () => {
    mkdirSync(join(dir, "empty", "public"), { recursive: true });
    writeFileSync(join(dir, "empty", "public", "manifest.json"), JSON.stringify({ name: "App" }));
    expect(await main(["gen", "--root", "empty"], io, dir)).toBe(2);
    expect(err).toEqual([
      "cdk-likec4: error: Found no cloud assembly under empty.\n" +
        "Fix: Run `cdk synth` in each CDK app under it first, or pass with --root the folder that holds them.",
    ]);
  });

  it("exits 2 when the root cannot be read", async () => {
    expect(await main(["gen", "--root", "missing"], io, dir)).toBe(2);
    expect(err[0]).toMatch(/^cdk-likec4: error: Cannot read missing \(ENOENT\)\./);
  });

  it.each([
    [
      ["gen", "--root", ".", "--assembly", "cdk.out"],
      "--root and --assembly cannot be used together",
    ],
    [["check", "-r", ".", "--config", "c.ts"], "--root and --config cannot be used together"],
    [
      ["explain", "x", "--root", ".", "--assembly", "cdk.out"],
      "--root and --assembly cannot be used together",
    ],
    [
      ["explain", "x", "-r", ".", "--config", "c.ts"],
      "--root and --config cannot be used together",
    ],
  ])("exits 2 with usage for %j", async (argv, message) => {
    fixtureApp("a", "artifact-store");
    expect(await main(argv, io, dir)).toBe(2);
    expect((err[0] as string).split("\n")[0]).toBe(`cdk-likec4: error: ${message}`);
    expect(out).toEqual([]);
    expect(existsSync(join(dir, "a", MODEL))).toBe(false);
  });
});

describe("cdk-likec4 check --root", () => {
  it("exits 1 for the stale app, still reports the other, and names gen --root in the fix", async () => {
    const a = fixtureApp("a", "artifact-store");
    const b = fixtureApp("b", "multi-stack");
    expect(await main(["gen", "--root", "."], io, dir)).toBe(0);
    writeFileSync(join(b, MODEL), `${read(join(b, MODEL))}\n`);
    const before = read(join(b, MODEL));
    out = [];
    err = [];
    expect(await main(["check", "--root", "."], io, dir)).toBe(1);
    expect(out).toEqual([`a: ${MODEL} is up to date`]);
    expect(err.length).toBe(1);
    const [cause, fix] = (err[0] as string).split("\n");
    expect(cause).toMatch(/^b: cdk-likec4: .* is out of date \(first difference at line \d+\)\.$/);
    expect(fix).toBe("b: Fix: Run `cdk-likec4 gen --root .` and commit the result.");
    expect(read(join(b, MODEL))).toBe(before);
    expect(existsSync(join(a, MODEL))).toBe(true);
  });

  it("names --out in the fix when it is given, and running the fix makes check pass", async () => {
    fixtureApp("a", "artifact-store");
    expect(await main(["check", "--root", ".", "--out", "o"], io, dir)).toBe(1);
    const command = fixCommand((err[0] as string).replaceAll(/^a: /gm, ""));
    expect(command).toEqual(["cdk-likec4", "gen", "--root", ".", "--out", "o"]);
    expect(await main(command.slice(1), io, dir)).toBe(0);
    out = [];
    expect(await main(["check", "--root", ".", "--out", "o"], io, dir)).toBe(0);
    expect(out).toEqual([`a: ${join("o", "model.c4")} is up to date`]);
  });

  it("exits with the highest exit code of the apps", async () => {
    bucketApp("a");
    writeFileSync(join(dir, "a", "cdk.out", "S.template.json"), "{");
    fixtureApp("b", "artifact-store");
    expect(await main(["check", "--root", "."], io, dir)).toBe(2);
    expect(err.map((text) => text.split(": ")[0])).toEqual(["a", "b"]);
  });
});

describe("cdk-likec4 explain --root", () => {
  it("prints what explain prints for the one assembly under the root, with no prefix", async () => {
    const a = fixtureApp(join("apps", "a"), "artifact-store");
    const args = ["cdkLikec4Sample"];
    expect(await main(["explain", ...args], io, a)).toBe(0);
    const alone = out;
    expect(alone[0]).toBe("module cdkLikec4Sample");
    for (const root of [".", "apps", join("apps", "a")]) {
      out = [];
      expect(await main(["explain", ...args, "--root", root], io, dir)).toBe(0);
      expect(out).toEqual(alone);
    }
    expect(err).toEqual([]);
    expect(existsSync(join(a, MODEL))).toBe(false);
  });

  it("reads the config in the app's folder", async () => {
    writeFileSync(
      join(bucketApp("a"), "cdk-likec4.config.ts"),
      'export default { rename: { "S/B": "renamed" } };\n',
    );
    expect(await main(["explain", "S/B", "--root", "."], io, dir)).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toBe("element s.renamed");
  });

  it("exits 2 with the error of explain when the id matches nothing", async () => {
    const a = bucketApp("a");
    expect(await main(["explain", "s.bb"], io, a)).toBe(2);
    const alone = err;
    err = [];
    expect(await main(["explain", "s.bb", "--root", "."], io, dir)).toBe(2);
    expect(err).toEqual(alone);
    expect(out).toEqual([]);
  });

  it("exits 2 and names each app when the root holds several assemblies", async () => {
    bucketApp(join("apps", "b"));
    const a = bucketApp(join("apps", "a"));
    cpSync(join(a, "cdk.out"), join(a, "cdk.out.prod"), { recursive: true });
    expect(await main(["explain", "S/B", "--root", "apps"], io, dir)).toBe(2);
    const [appA, appB] = [join("apps", "a"), join("apps", "b")];
    expect(err).toEqual([
      "cdk-likec4: error: explain reads one cloud assembly, but found 3 under apps: " +
        `${join(appA, "cdk.out")} (app ${appA}), ${join(appA, "cdk.out.prod")} (app ${appA}), ` +
        `${join(appB, "cdk.out")} (app ${appB}).\n` +
        "Fix: Pass one app's folder with --root, or one of the cloud assemblies with --assembly.",
    ]);
    expect(out).toEqual([]);
  });

  it("warns of a linked cdk.out, which it does not count", async () => {
    const a = bucketApp("a");
    mkdirSync(join(dir, "b"));
    writeFileSync(join(dir, "b", "cdk.json"), "{}");
    symlinkSync(join(a, "cdk.out"), join(dir, "b", "cdk.out"), "dir");
    expect(await main(["explain", "S/B", "--root", "."], io, dir)).toBe(0);
    expect(err).toEqual([
      expect.stringMatching(/^cdk-likec4: warning: b\/cdk\.out is a symbolic link, /),
    ]);
    expect(out[0]).toBe("element s.b");
  });

  it("exits 2 with the error of gen --root when the root holds no cloud assembly", async () => {
    mkdirSync(join(dir, "empty"));
    expect(await main(["gen", "--root", "empty"], io, dir)).toBe(2);
    const gen = err;
    err = [];
    expect(await main(["explain", "S/B", "--root", "empty"], io, dir)).toBe(2);
    expect(err).toEqual(gen);
    expect(err[0]).toContain("Found no cloud assembly under empty.");
  });
});
