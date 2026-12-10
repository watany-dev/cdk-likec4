// Runs LikeC4 on every fixture's expected/ directory; each one is its own LikeC4 workspace.
//   node scripts/fixture-diagrams.mjs validate   → likec4 validate fixtures/<name>/expected
//   node scripts/fixture-diagrams.mjs dot        → likec4 gen dot ... -o diagrams/<name>
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const mode = process.argv[2];
if (mode !== "validate" && mode !== "dot")
  throw new Error("usage: fixture-diagrams.mjs validate|dot");
const likec4 = join("node_modules", ".bin", process.platform === "win32" ? "likec4.cmd" : "likec4");
const fixtures = readdirSync("fixtures", { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join("fixtures", entry.name, "expected")))
  .map((entry) => entry.name)
  .sort();
if (fixtures.length === 0) throw new Error("No fixtures/*/expected workspaces found");
for (const name of fixtures) {
  const workspace = join("fixtures", name, "expected");
  const args =
    mode === "validate"
      ? ["validate", workspace]
      : ["gen", "dot", workspace, "-o", join("diagrams", name)];
  console.log(`likec4 ${args.join(" ")}`);
  execFileSync(likec4, args, { stdio: "inherit" });
}
