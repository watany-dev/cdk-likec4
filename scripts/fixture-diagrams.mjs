import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fixtureWorkspaces, likec4 } from "./likec4-fixtures.mjs";

const mode = process.argv[2];
if (mode !== "validate" && mode !== "dot")
  throw new Error("usage: fixture-diagrams.mjs validate|dot");
const fixtures = fixtureWorkspaces();
for (const name of fixtures) {
  const workspace = join("fixtures", name, "expected");
  const args =
    mode === "validate"
      ? ["validate", workspace]
      : ["gen", "dot", workspace, "-o", join("diagrams", name)];
  console.log(`likec4 ${args.join(" ")}`);
  execFileSync(likec4, args, { stdio: "inherit" });
}
