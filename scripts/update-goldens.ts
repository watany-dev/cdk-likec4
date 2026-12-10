// Lever: regenerate every fixture's expected/model.c4 through the real CLI. Review the diff.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURE_NAMES, synthFixture } from "../fixtures/fixtures.js";
import { main } from "../src/cli/main.js";

const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-goldens-"));
try {
  for (const name of FIXTURE_NAMES) {
    synthFixture(name, join(dir, name));
    const out = join("fixtures", name, "expected");
    if (main(["gen", "--assembly", join(dir, name), "--out", out]) !== 0)
      throw new Error(`gen failed for ${name}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
