// Packs cdk-likec4 as npm would publish it, installs the tarball into an empty
// app outside the repository, and runs `npx cdk-likec4 gen` and `check` there
// against the cdk.out that `npm run synth` wrote. Run `npm run synth` first.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const fixture = process.env.FIXTURE ?? "artifact-store";
const assembly = resolve("cdk.out");
if (!existsSync(join(assembly, "manifest.json")))
  throw new Error(`No cloud assembly at ${assembly}. Run \`npm run synth\` first.`);
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const work = mkdtempSync(join(tmpdir(), "cdk-likec4-pack-"));

function run(command, args, cwd, expectedStatus) {
  console.log(`$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { cwd, encoding: "utf8", shell: false });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status !== expectedStatus)
    throw new Error(
      `Expected exit ${expectedStatus}, got ${result.status}: ${command} ${args.join(" ")}`,
    );
  return result;
}

try {
  const [packed] = JSON.parse(
    execFileSync(npm, ["pack", "--json", "--pack-destination", work], { encoding: "utf8" }),
  );
  const allowed = /^(package\.json|README\.md|LICENSE|lib\/(bin|src\/(cli|core))\/[\w-]+\.js)$/;
  const unexpected = packed.files.map((file) => file.path).filter((path) => !allowed.test(path));
  if (unexpected.length > 0) throw new Error(`Unexpected files in the tarball: ${unexpected}`);
  console.log(`Packed ${packed.filename}: ${packed.files.length} files, ${packed.size} bytes`);

  const app = join(work, "app");
  cpSync(assembly, join(app, "cdk.out"), { recursive: true });
  writeFileSync(join(app, "package.json"), `${JSON.stringify({ private: true }, null, 2)}\n`);
  run(npm, ["install", "--no-audit", "--no-fund", join(work, packed.filename)], app, 0);

  run(npx, ["--no-install", "cdk-likec4", "gen"], app, 0);
  const model = join(app, "architecture", "generated", "model.c4");
  const expected = join("fixtures", fixture, "expected", "model.c4");
  if (!readFileSync(model).equals(readFileSync(expected)))
    throw new Error(`${model} differs from ${expected}`);
  run(npx, ["--no-install", "cdk-likec4", "check"], app, 0);

  writeFileSync(join(app, "architecture", "views.c4"), "views {\n  view gone of gone {}\n}\n");
  run(npx, ["--no-install", "cdk-likec4", "check"], app, 1);
  console.log("pack smoke test passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
