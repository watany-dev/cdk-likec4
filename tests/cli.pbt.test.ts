import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, inject, it } from "vite-plus/test";
import { FIXTURE_NAMES } from "../fixtures/fixtures.js";
import { main } from "../src/cli/main.js";

const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-check-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const quiet = { stdout: () => {}, stderr: () => {} };

/** A text edit that always changes `text`. */
const edit = (text: string) =>
  fc
    .record({
      at: fc.nat({ max: text.length }),
      remove: fc.nat({ max: 3 }),
      insert: fc.string({ maxLength: 3 }),
    })
    .map(({ at, remove, insert }) => text.slice(0, at) + insert + text.slice(at + remove))
    .filter((edited) => edited !== text);

/** Ids a hand-written file can reference in a P0 model.c4: its one module and `module.leaf`. */
function elementIds(model: string): string[] {
  const module = /^ {2}(\w+) = module /m.exec(model)?.[1];
  const leaves = [...model.matchAll(/^ {4}(\w+) = \w+ '/gm)].map(
    (match) => `${module}.${match[1]}`,
  );
  if (module === undefined || leaves.length === 0)
    throw new Error("model.c4 has no module or leaf");
  return [module, ...leaves];
}

const view = (id: string) => `views {\n  view v {\n    include ${id}\n  }\n}\n`;

describe("check command invariants", () => {
  it("INV-11: check exits 0 right after gen, 1 after any edit to model.c4, and never writes", async () => {
    const assemblies = inject("assemblies");
    const argsOf = (name: string) => [
      "--assembly",
      join(assemblies, name),
      "--out",
      join(dir, "edit", name, "generated"),
    ];
    // Generation is deterministic (INV-6), so the exit-0 half needs one run per fixture.
    for (const name of FIXTURE_NAMES) {
      expect(await main(["gen", ...argsOf(name)], quiet)).toBe(0);
      expect(await main(["check", ...argsOf(name)], quiet)).toBe(0);
    }
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...FIXTURE_NAMES).chain((name) => {
          const golden = readFileSync(join("fixtures", name, "expected", "model.c4"), "utf8");
          return fc.tuple(fc.constant(name), edit(golden));
        }),
        async ([name, edited]) => {
          const generated = join(dir, "edit", name, "generated");
          expect(await main(["gen", ...argsOf(name)], quiet)).toBe(0);
          writeFileSync(join(generated, "model.c4"), edited);
          expect(await main(["check", ...argsOf(name)], quiet)).toBe(1);
          expect(readFileSync(join(generated, "model.c4"), "utf8")).toBe(edited);
          expect(readdirSync(generated)).toEqual(["model.c4"]);
        },
      ),
    );
  });

  it("INV-12: check exits 0 when a hand-written view includes a generated id, 1 with file:line when the id is not in the model", async () => {
    const assemblies = inject("assemblies");
    // Each case loads the LikeC4 workspace twice, so it runs a tenth of FC_RUNS.
    const numRuns = Math.ceil((fc.readConfigureGlobal().numRuns ?? 100) / 10);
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
          expect(err.join("\n")).toContain(`cdk-likec4: ${join(root, "views.c4")}:3: `);
          expect(readdirSync(root).sort()).toEqual(["generated", "views.c4"]);
        },
      ),
      { numRuns },
    );
  });
});
