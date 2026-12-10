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

describe("check command invariants", () => {
  it("INV-11: check exits 0 right after gen, 1 after any edit to model.c4, and never writes", async () => {
    const assemblies = inject("assemblies");
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...FIXTURE_NAMES).chain((name) => {
          const golden = readFileSync(join("fixtures", name, "expected", "model.c4"), "utf8");
          return fc.tuple(fc.constant(name), edit(golden));
        }),
        async ([name, edited]) => {
          const args = ["--assembly", join(assemblies, name), "--out", join(dir, name)];
          const file = join(dir, name, "model.c4");
          expect(await main(["gen", ...args], quiet)).toBe(0);
          expect(await main(["check", ...args], quiet)).toBe(0);
          writeFileSync(file, edited);
          expect(await main(["check", ...args], quiet)).toBe(1);
          expect(readFileSync(file, "utf8")).toBe(edited);
          expect(readdirSync(join(dir, name))).toEqual(["model.c4"]);
        },
      ),
    );
  });
});
