import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { assembly, fixCommand, logicalPart, slashed } from "./helpers.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, inject, it } from "vite-plus/test";
import { FIXTURE_NAMES } from "../fixtures/fixtures.js";
import { main } from "../src/cli/main.js";
import { compare } from "../src/core/compare.js";

const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const quiet = { stdout: () => {}, stderr: () => {} };

const edit = (text: string) =>
  fc
    .record({
      at: fc.oneof(fc.nat({ max: text.length }), fc.constantFrom(0, text.length)),
      remove: fc.nat({ max: 3 }),
      insert: fc.oneof(
        fc.string({ maxLength: 3 }),
        fc.string({ unit: fc.constantFrom("\n", "\r", "\uFEFF", " "), maxLength: 3 }),
      ),
    })
    .map(({ at, remove, insert }) => text.slice(0, at) + insert + text.slice(at + remove))
    .filter((edited) => edited !== text);

/** Lines with their terminators, so a missing or extra final newline is a line that differs. */
const linesOf = (text: string) => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

/** 1-based line that check names: the first line, terminator included, that the two files do not share. */
function firstChangedLine(committed: Buffer, generated: Buffer): number {
  const left = linesOf(committed.toString("latin1"));
  const right = linesOf(generated.toString("latin1"));
  let line = 0;
  while (left[line] === right[line]) line++;
  return line + 1;
}

/** Every module id and every leaf as `<module>.<leaf>`. */
function elementIds(model: string): string[] {
  const ids: string[] = [];
  let module = "";
  for (const line of logicalPart(model).split("\n")) {
    const opened = /^ {2}(\w+) = module /.exec(line)?.[1];
    if (opened !== undefined) {
      module = opened;
      ids.push(opened);
    }
    const leaf = /^ {4}(\w+) = \w+ '/.exec(line)?.[1];
    if (leaf !== undefined) ids.push(`${module}.${leaf}`);
  }
  if (module === "" || ids.length === 1) throw new Error("model.c4 has no module or leaf");
  return ids;
}

const view = (id: string) => `views {\n  view v {\n    include ${id}\n  }\n}\n`;

const editArgs = (name: string) => [
  "--assembly",
  join(inject("assemblies"), name),
  "--out",
  join(dir, "edit", name, "generated"),
];

const LIKEC4_RUNS_DIVISOR = 10;

describe("check command invariants", () => {
  it("INV-11: check exits 0 right after gen, once per fixture because gen is deterministic", async () => {
    for (const name of FIXTURE_NAMES) {
      expect(await main(["gen", ...editArgs(name)], quiet)).toBe(0);
      expect(await main(["check", ...editArgs(name)], quiet)).toBe(0);
    }
  });

  it("INV-11: check exits 1 after any edit to model.c4, names the first changed line, and never writes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...FIXTURE_NAMES).chain((name) => {
          const golden = readFileSync(join("fixtures", name, "expected", "model.c4"), "utf8");
          return fc.tuple(fc.constant(name), edit(golden));
        }),
        async ([name, edited]) => {
          const generated = join(dir, "edit", name, "generated");
          expect(await main(["gen", ...editArgs(name)], quiet)).toBe(0);
          const fresh = readFileSync(join(generated, "model.c4"));
          writeFileSync(join(generated, "model.c4"), edited);
          const err: string[] = [];
          const io = { ...quiet, stderr: (line: string) => err.push(line) };
          expect(await main(["check", ...editArgs(name)], io)).toBe(1);
          const line = firstChangedLine(readFileSync(join(generated, "model.c4")), fresh);
          expect(err.join("\n")).toContain(`(first difference at line ${line}).`);
          expect(readFileSync(join(generated, "model.c4"), "utf8")).toBe(edited);
          expect(readdirSync(generated)).toEqual(["model.c4"]);
        },
      ),
    );
  });

  it("INV-12: check exits 0 when a hand-written view includes a generated id, 1 with file:line when the id is not in the model", async () => {
    const assemblies = inject("assemblies");
    const numRuns = Math.ceil((fc.readConfigureGlobal().numRuns ?? 100) / LIKEC4_RUNS_DIVISOR);
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...FIXTURE_NAMES).chain((name) => {
          const ids = elementIds(
            readFileSync(join("fixtures", name, "expected", "model.c4"), "utf8"),
          );
          return fc
            .tuple(
              fc.constant(name),
              fc.constantFrom(...ids),
              fc.stringMatching(/^[A-Za-z0-9]{1,4}$/),
            )
            .filter(([, id, suffix]) => !ids.includes(id + suffix));
        }),
        async ([name, id, suffix]) => {
          const root = join(dir, "views", name);
          const args = ["--assembly", join(assemblies, name), "--out", join(root, "generated")];
          const err: string[] = [];
          expect(await main(["gen", ...args], quiet)).toBe(0);
          writeFileSync(join(root, "views.c4"), view(id));
          expect(await main(["check", ...args], quiet)).toBe(0);
          writeFileSync(join(root, "views.c4"), view(id + suffix));
          expect(
            await main(["check", ...args], { ...quiet, stderr: (line) => err.push(line) }),
          ).toBe(1);
          expect(err.join("\n")).toContain(`cdk-likec4: ${slashed(join(root, "views.c4"))}:3: `);
          expect(readdirSync(root).sort()).toEqual(["generated", "views.c4"]);
        },
      ),
      { numRuns },
    );
  });

  it("INV-12: the error lines that check prints are in order and each once, as printed with account IDs masked", async () => {
    const root = join(dir, "masked");
    const args = [
      "--assembly",
      join(inject("assemblies"), "artifact-store"),
      "--out",
      join(root, "generated"),
    ];
    expect(await main(["gen", ...args], quiet)).toBe(0);
    const numRuns = Math.ceil((fc.readConfigureGlobal().numRuns ?? 100) / LIKEC4_RUNS_DIVISOR);
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.oneof(fc.stringMatching(/^[0-9]{12}$/), fc.stringMatching(/^[0-9]$/)), {
          minLength: 2,
          maxLength: 4,
        }),
        async (suffixes) => {
          writeFileSync(join(root, "views.c4"), view(suffixes.map((s) => `gone${s}`).join(", ")));
          const err: string[] = [];
          expect(
            await main(["check", ...args], { ...quiet, stderr: (line) => err.push(line) }),
          ).toBe(1);
          const errors = err.join("\n").split("\n").slice(0, -1);
          expect(errors.length).toBeGreaterThan(0);
          for (const error of errors) expect(error).toMatch(/^cdk-likec4: \S+views\.c4:3: /);
          expect(errors).toEqual([...new Set(errors)].sort(compare));
        },
      ),
      { numRuns },
    );
  });

  it("check's Fix line is a gen command that sh runs on the same --assembly and --out, whatever characters the paths hold", async () => {
    const files = assembly({ Q: { type: "AWS::SQS::Queue", path: "Queue/Resource" } }).files;
    // Characters sh treats specially and a leading dash. Without `.` and a leading `/`, --out stays
    // inside cwd and cannot reach a file of the assembly.
    const special = Array.from(" \t'\"\\$`*?~#;&|()<>!=-aé");
    // Windows has no file names with these characters, and drops spaces at the end of a name.
    const unusable = process.platform === "win32" ? /[\s"\\*?|<>]/ : /^$/;
    const unit = fc.constantFrom(...special.filter((c) => !unusable.test(c)));
    const name = fc.string({ unit, minLength: 1, maxLength: 8 });
    const out = fc
      .array(fc.string({ unit, maxLength: 4 }), { maxLength: 3 })
      .map((segments) => segments.join("/"))
      .filter((path) => !path.startsWith("/"));
    await fc.assert(
      fc.asyncProperty(name, out, async (assemblyDir, outDir) => {
        const cwd = mkdtempSync(join(dir, "fix-"));
        mkdirSync(join(cwd, assemblyDir));
        for (const [file, json] of Object.entries(files))
          writeFileSync(join(cwd, assemblyDir, file), JSON.stringify(json));
        const err: string[] = [];
        const io = { ...quiet, stderr: (line: string) => err.push(line) };
        expect(await main(["check", `--assembly=${assemblyDir}`, `--out=${outDir}`], io, cwd)).toBe(
          1,
        );
        const [bin, command, ...args] = fixCommand(err.join("\n"));
        expect([bin, command]).toEqual(["cdk-likec4", "gen"]);
        expect(await main([command as string, ...args], quiet, cwd)).toBe(0);
        expect(existsSync(resolve(cwd, outDir, "model.c4"))).toBe(true);
      }),
    );
  });
});
