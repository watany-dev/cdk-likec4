import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

// The diagram scripts share one fixture list so validate, DOT/SVG and PNG always cover the same workspaces.
export const likec4 = join(
  "node_modules",
  ".bin",
  process.platform === "win32" ? "likec4.cmd" : "likec4",
);

/** Names of `fixtures/<name>` that have an `expected` LikeC4 workspace, sorted. */
export function fixtureWorkspaces() {
  const fixtures = readdirSync("fixtures", { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join("fixtures", entry.name, "expected")))
    .map((entry) => entry.name)
    .sort();
  if (fixtures.length === 0) throw new Error("No fixtures/*/expected workspaces found");
  return fixtures;
}
