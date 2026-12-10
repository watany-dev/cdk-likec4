// Lever: regenerate every fixture's expected/model.c4 from an in-process synth. Review the diff.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURE_NAMES, synthFixture } from "../fixtures/fixtures.js";
import { loadAssembly } from "../src/cli/load.js";
import { generate } from "../src/core/index.js";

const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-goldens-"));
try {
  for (const name of FIXTURE_NAMES) {
    synthFixture(name, join(dir, name));
    const { model, warnings } = generate(loadAssembly(join(dir, name)));
    for (const warning of warnings) console.warn(`${name}: warning: ${warning}`);
    const out = join("fixtures", name, "expected");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "model.c4"), model);
    console.log(`Wrote ${join(out, "model.c4")}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
