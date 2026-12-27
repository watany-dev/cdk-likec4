import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vite-plus/test";
import { main, USAGE } from "../src/cli/main.js";
import { CONFIG_STARTER, CONTEXT_STARTER, VIEWS_STARTER } from "../src/core/index.js";
import { slashed } from "./helpers.js";

const CONFIG = "cdk-likec4.config.ts";
const VIEWS = "architecture/views.c4";
const CONTEXT = "architecture/context.c4";
const STARTERS = { [CONFIG]: CONFIG_STARTER, [VIEWS]: VIEWS_STARTER, [CONTEXT]: CONTEXT_STARTER };
const GEN = ["gen", "--assembly", join(inject("assemblies"), "api-lambda-dynamodb")];
const CHECK = ["check", ...GEN.slice(1)];

let dir: string;
let out: string[];
let err: string[];
const io = { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) };
const read = (file: string) => readFileSync(join(dir, file), "utf8");
function put(file: string, text: string): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}
/** The config imports cdk-likec4, which an app has in its node_modules. */
function installPackage(): void {
  put("node_modules/cdk-likec4/package.json", '{"type":"module","exports":"./index.js"}');
  put("node_modules/cdk-likec4/index.js", "export const defineConfig = (config) => config;\n");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cdk-likec4-init-"));
  out = [];
  err = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("cdk-likec4 init", () => {
  it("writes the three starters in an empty directory, and gen and check pass with them", async () => {
    installPackage();
    expect(await main(["init"], io, dir)).toBe(0);
    expect(out).toEqual([`Wrote ${CONFIG}`, `Wrote ${VIEWS}`, `Wrote ${CONTEXT}`]);
    for (const [file, text] of Object.entries(STARTERS)) expect(read(file)).toBe(text);
    expect(await main(GEN, io, dir)).toBe(0);
    expect(read("architecture/generated/model.c4")).toBe(
      readFileSync("fixtures/api-lambda-dynamodb/expected/model.c4", "utf8"),
    );
    expect(await main(CHECK, io, dir)).toBe(0);
    expect(err).toEqual([]);
  });
  it("gives examples that gen and check accept together once uncommented", async () => {
    installPackage();
    put(CONFIG, CONFIG_STARTER.replaceAll(/^ {2}\/\/ /gm, "  "));
    for (const [file, text] of [
      [VIEWS, VIEWS_STARTER],
      [CONTEXT, CONTEXT_STARTER],
    ] as const) {
      const example = text.slice(text.indexOf("\n\n") + 2);
      expect(example).toMatch(/^(\/\/( .*)?\n)+$/);
      put(file, example.replaceAll(/^\/\/ ?/gm, ""));
    }
    expect(await main(GEN, io, dir)).toBe(0);
    expect(read("architecture/generated/model.c4")).toContain(
      "    orderTable = database 'Orders table' {\n",
    );
    expect(await main(CHECK, io, dir)).toBe(0);
    expect(err).toEqual([]);
  });
  it.each(Object.keys(STARTERS))("keeps an existing %s and writes the others", async (kept) => {
    put(kept, "mine");
    expect(await main(["init"], io, dir)).toBe(0);
    expect(out).toEqual(
      Object.keys(STARTERS).map((file) =>
        file === kept ? `Kept ${file}, which already exists` : `Wrote ${file}`,
      ),
    );
    for (const [file, text] of Object.entries(STARTERS))
      expect(read(file)).toBe(file === kept ? "mine" : text);
    expect(err).toEqual([]);
  });
  it("changes nothing when run again", async () => {
    await main(["init"], io, dir);
    out = [];
    expect(await main(["init"], io, dir)).toBe(0);
    expect(out).toEqual(Object.keys(STARTERS).map((file) => `Kept ${file}, which already exists`));
    for (const [file, text] of Object.entries(STARTERS)) expect(read(file)).toBe(text);
  });
  it("writes beside --out, where check looks for hand-written files, and to --config", async () => {
    const generated = join(dir, "docs", "generated");
    expect(await main(["init", "--out", generated, "--config", "conf/c4.ts"], io, dir)).toBe(0);
    expect(out).toEqual([
      "Wrote conf/c4.ts",
      `Wrote ${slashed(join(dir, "docs", "views.c4"))}`,
      `Wrote ${slashed(join(dir, "docs", "context.c4"))}`,
    ]);
    expect(read("conf/c4.ts")).toBe(CONFIG_STARTER);
    expect(read("docs/views.c4")).toBe(VIEWS_STARTER);
    expect(existsSync(generated)).toBe(false);
  });
  it("exits 2 with cause and fix when a folder of the files is a file", async () => {
    put("architecture", "a file");
    expect(await main(["init"], io, dir)).toBe(2);
    expect(err).toEqual([
      `cdk-likec4: error: Cannot write ${VIEWS} (EEXIST).\n` +
        "Fix: Run init in a writable directory, and pass with --out and --config paths whose folders are not files.",
    ]);
  });
  it("exits 2, not reporting the file as kept, when it cannot be written", async () => {
    expect(await main(["init", "--config", `${"c".repeat(300)}.ts`], io, dir)).toBe(2);
    expect(out).toEqual([]);
    expect(err).toEqual([
      expect.stringMatching(
        /^cdk-likec4: error: Cannot write c+\.ts \((ENAMETOOLONG|ENOENT|EINVAL)\)\.\nFix: /,
      ),
    ]);
  });
  it.each([
    ["--assembly", ["--assembly", "cdk.out"]],
    ["--root", ["--root", "."]],
    ["--verbose", ["--verbose"]],
  ])("exits 2 for %s, which it does not use", async (name, args) => {
    expect(await main(["init", ...args], io, dir)).toBe(2);
    expect(err).toEqual([`cdk-likec4: error: init does not take ${name}\n${USAGE}`]);
    expect(existsSync(join(dir, CONFIG))).toBe(false);
  });
  it("exits 2 for an extra argument", async () => {
    expect(await main(["init", "app"], io, dir)).toBe(2);
    expect(err[0]).toContain('got "init app"');
  });
});
