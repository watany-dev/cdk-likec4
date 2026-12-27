import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vite-plus/test";
import { main, USAGE } from "../src/cli/main.js";
import { assembly } from "./helpers.js";
import type { TestResource } from "./helpers.js";

const CONFIG = "cdk-likec4.config.ts";
const CONTEXT = "architecture/context.c4";
const VIEWS = "architecture/views.c4";
const FILES = [CONFIG, CONTEXT, VIEWS] as const;

let dir: string;
let out: string[];
let err: string[];
const io = { stdout: (line: string) => out.push(line), stderr: (line: string) => err.push(line) };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cdk-likec4-init-"));
  out = [];
  err = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const read = (file: string) => readFileSync(join(dir, file), "utf8");

function write(file: string, text: string): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
}

/** Every file under `dir` with its text. */
function contents(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
      .map((file) => [file.replaceAll("\\", "/"), read(file)]),
  );
}

async function run(...argv: string[]): Promise<number> {
  out = [];
  err = [];
  return await main(argv, io, dir);
}

async function expectOk(...argv: string[]): Promise<void> {
  const code = await run(...argv);
  expect({ code, err }).toEqual({ code: 0, err: [] });
}

/** Stands in for the installed package that the config imports. */
function installStub(): void {
  write(
    "node_modules/cdk-likec4/package.json",
    '{ "name": "cdk-likec4", "type": "module", "exports": "./index.js" }\n',
  );
  write("node_modules/cdk-likec4/index.js", "export const defineConfig = (config) => config;\n");
}

describe("cdk-likec4 init", () => {
  it("writes the config file and the two hand-written files, and nothing else", async () => {
    await expectOk("init");
    expect(out).toEqual([`Wrote ${CONFIG}`, `Wrote ${CONTEXT}`, `Wrote ${VIEWS}`]);
    const written = contents();
    expect(Object.keys(written).sort()).toEqual([...FILES].sort());
    for (const text of Object.values(written)) expect(text).toMatch(/^[^\r]+[^\n]\n$/);
  });

  const subsets = Array.from({ length: 8 }, (_, bits) =>
    FILES.filter((_file, i) => bits & (1 << i)),
  );
  it.each(subsets.map((existing) => ({ existing })))(
    "keeps $existing as they are and writes the others; a second run changes nothing",
    async ({ existing }) => {
      await expectOk("init");
      const fresh = contents();
      rmSync(join(dir, CONFIG));
      rmSync(join(dir, "architecture"), { recursive: true });
      const mine = Object.fromEntries(existing.map((file) => [file, `mine: ${file}\r\n`]));
      for (const [file, text] of Object.entries(mine)) write(file, text);

      await expectOk("init");
      const kept = (file: string) => `Kept ${file}, which already exists`;
      expect(out).toEqual(
        FILES.map((file) => (existing.includes(file) ? kept(file) : `Wrote ${file}`)),
      );
      expect(contents()).toEqual({ ...fresh, ...mine });

      await expectOk("init");
      expect(out).toEqual(FILES.map(kept));
      expect(contents()).toEqual({ ...fresh, ...mine });
    },
  );

  it("leaves the output of gen as it is without the files, and check passes", async () => {
    cpSync(join(inject("assemblies"), "artifact-store"), join(dir, "cdk.out"), { recursive: true });
    installStub();
    await expectOk("init");
    await expectOk("gen");
    expect(read("architecture/generated/model.c4")).toBe(
      readFileSync("fixtures/artifact-store/expected/model.c4", "utf8"),
    );
    await expectOk("check");
  });

  it("writes the .c4 files into the parent of --out, where check reads them", async () => {
    await expectOk("init", "--out", "docs/c4/model");
    expect(out).toEqual([`Wrote ${CONFIG}`, "Wrote docs/c4/context.c4", "Wrote docs/c4/views.c4"]);
    expect(Object.keys(contents()).sort()).toEqual([
      CONFIG,
      "docs/c4/context.c4",
      "docs/c4/views.c4",
    ]);
  });

  it.each([["assembly", "x"], ["root", "x"], ["config", "x"], ["verbose"]])(
    "rejects --%s, which it would not follow, and writes nothing",
    async (name, ...value) => {
      expect(await run("init", `--${name}`, ...value)).toBe(2);
      expect(err).toEqual([
        `cdk-likec4: error: init and --${name} cannot be used together\n${USAGE}`,
      ]);
      expect(out).toEqual([]);
      expect(contents()).toEqual({});
    },
  );

  it("exits 2 with cause and fix when the parent of --out is a file, and a run after the fix writes the rest", async () => {
    write("taken", "mine");
    expect(await run("init", "--out", "taken/generated")).toBe(2);
    expect(err).toEqual([
      "cdk-likec4: error: Cannot write context.c4 into taken, the parent of --out (EEXIST).\n" +
        "Fix: Pass with --out a directory whose parent is writable; the parent is created if " +
        "missing and must not be a file.",
    ]);
    expect(out).toEqual([`Wrote ${CONFIG}`]);
    expect(read("taken")).toBe("mine");
    await expectOk("init");
    expect(Object.keys(contents()).sort()).toEqual([...FILES, "taken"].sort());
  });

  it("exits 2 with cause and fix when the config file cannot be written, before the others", async () => {
    expect(await main(["init"], io, join(dir, "gone"))).toBe(2);
    expect(err).toEqual([
      `cdk-likec4: error: Cannot write ${CONFIG} into the working directory (ENOENT).\n` +
        "Fix: Run init in a writable directory, the one where you run gen and check.",
    ]);
    expect(out).toEqual([]);
    expect(existsSync(join(dir, "gone"))).toBe(false);
  });
});

describe("the commented examples of cdk-likec4 init", () => {
  const TABLE: TestResource = { type: "AWS::DynamoDB::Table", path: "Orders/Resource" };
  const HANDLER: TestResource = { type: "AWS::Lambda::Function", path: "Handler/Resource" };
  // Its relation to the table has confidence medium, which the relations example leaves out.
  const CANARY: TestResource = {
    type: "AWS::Synthetics::Canary",
    path: "Probe/Resource",
    properties: { RunConfig: { EnvironmentVariables: { TABLE: { Ref: "Orders" } } } },
  };

  function writeAssembly(resources: Record<string, TestResource>): void {
    for (const [file, json] of Object.entries(assembly(resources, "ApiStack").files))
      write(`cdk.out/${file}`, JSON.stringify(json));
  }

  /** In the config, prose starts in upper case and a setting in lower case. */
  function uncommentConfig(): void {
    const text = read(CONFIG).replace(/^ {2}\/\/ (?=[a-z])/gm, "  ");
    expect(text.match(/^ {2}\w+(?=: )/gm)).toEqual([
      "  rename",
      "  title",
      "  describe",
      "  relations",
    ]);
    write(CONFIG, text);
  }

  /** In a .c4 file, everything after the first blank line is the example. */
  function uncommentC4(file: string): void {
    const text = read(file);
    const example = text.slice(text.indexOf("\n\n") + 2);
    for (const line of example.trimEnd().split("\n")) expect(line).toMatch(/^\/\/( |$)/);
    write(file, example.replace(/^\/\/ ?/gm, ""));
  }

  it.each([
    { files: [CONFIG] },
    { files: [CONTEXT] },
    { files: [VIEWS] },
    { files: [CONFIG, CONTEXT, VIEWS] },
  ])("pass gen and check when uncommented in $files", async ({ files }) => {
    writeAssembly({ Handler: HANDLER, Orders: TABLE, Probe: CANARY });
    installStub();
    await expectOk("gen", "--out", "plain");
    await expectOk("init");
    for (const file of files) {
      if (file === CONFIG) uncommentConfig();
      else uncommentC4(file);
    }
    await expectOk("gen");
    await expectOk("check");
    const plain = read("plain/model.c4");
    const model = read("architecture/generated/model.c4");
    if (!files.includes(CONFIG)) {
      expect(model).toBe(plain);
      return;
    }
    expect(model).toMatch(/^ +orderTable = \w+ 'Order table' \{$/m);
    expect(model).toContain("'Accepts orders'");
    expect(plain).toContain("confidence 'medium'");
    expect(model).not.toContain("confidence 'medium'");
  });

  it("make check name both .c4 files once the element that they reference is gone", async () => {
    writeAssembly({ Orders: TABLE });
    installStub();
    await expectOk("init");
    uncommentC4(CONTEXT);
    uncommentC4(VIEWS);
    await expectOk("gen");
    expect(await run("check")).toBe(1);
    const files = err.join("\n").match(/architecture\/\w+\.c4(?=:\d)/g);
    expect([...new Set(files)]).toEqual([CONTEXT, VIEWS]);
  });
});
