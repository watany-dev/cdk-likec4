import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface Case {
  readonly module: string;
  readonly constants?: Readonly<Record<string, number | boolean>>;
  readonly check: string;
  /** A temporal property instead of an invariant. */
  readonly temporal?: true;
  /** One change that breaks the rule, as a negative control: the check must then fail. */
  readonly broken?: readonly [find: string, replace: string];
  /** The issue of a known bug that the model reproduces: the check must fail until the fix changes the model. */
  readonly issue?: number;
}

const UP_TO_THREE = { A: 3, O: 1, AnyOwner: false, MaxRound: 4 };
const TWO_STAGES = { A: 3, O: 1, Ordered: true };
const CASES: readonly Case[] = [
  { module: "Attach", constants: UP_TO_THREE, check: "Terminates" },
  { module: "Attach", constants: UP_TO_THREE, check: "OwnersStay" },
  {
    module: "Attach",
    constants: UP_TO_THREE,
    check: "Terminates",
    broken: ["LET next == Settle(Chosen(owner))", "LET next == Chosen(owner)"],
  },
  {
    module: "Attach",
    constants: { A: 4, O: 0, AnyOwner: true, MaxRound: 20 },
    check: "Terminates",
    issue: 371,
  },
  { module: "Stages", constants: TWO_STAGES, check: "Agree" },
  { module: "Stages", constants: { A: 2, O: 2, Ordered: false }, check: "Maximal" },
  {
    module: "Stages",
    constants: TWO_STAGES,
    check: "Agree",
    broken: ["kept' = IF Disagree(kept \\ {a}) = {} THEN", "kept' = IF TRUE THEN"],
  },
  { module: "Stages", constants: TWO_STAGES, check: "Maximal", issue: 375 },
  { module: "Links", check: "Ends", temporal: true },
  { module: "Links", check: "Sound" },
  {
    module: "Links",
    check: "Sound",
    broken: ["IF Cardinality(s) = 1 THEN CHOOSE x \\in s : TRUE ELSE 0\n\nResolve", "1\n\nResolve"],
  },
  { module: "Links", check: "SameAnswer", issue: 372 },
  { module: "Links", check: "ExactlyOne", issue: 373 },
];

const cli = resolve("node_modules/tla-ts/dist/cli.js");

async function run({ module, constants = {}, check, temporal, broken }: Case) {
  const dir = mkdtempSync(join(tmpdir(), "cdk-likec4-specs-"));
  try {
    let spec = readFileSync(`specs/${module}.tla`, "utf8");
    if (broken !== undefined) {
      if (spec.split(broken[0]).length !== 2)
        throw new Error(`${module}.tla must hold ${JSON.stringify(broken[0])} exactly once.`);
      spec = spec.replace(broken[0], () => broken[1]);
    }
    writeFileSync(join(dir, `${module}.tla`), spec);
    writeFileSync(
      join(dir, `${module}.cfg`),
      [
        "SPECIFICATION Spec",
        ...Object.entries(constants).map(
          ([name, value]) => `CONSTANT ${name} = ${String(value).toUpperCase()}`,
        ),
        `${temporal ? "PROPERTY" : "INVARIANT"} ${check}`,
        "",
      ].join("\n"),
    );
    const child = spawn(process.execPath, [cli, `${module}.tla`], { cwd: dir });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (text: string) => (output += text));
    const [status] = await once(child, "close");
    return { status, output };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The line to print, or an error when the result is not the expected one. */
async function verify(each: Case): Promise<string> {
  const { module, constants, check, broken, issue } = each;
  const { status, output } = await run(each);
  const violated =
    output.includes(`Invariant ${check} is violated`) ||
    output.includes(`Temporal property ${check} was violated`);
  const holds = status === 0 && output.includes("No error has been found");
  const expected = broken !== undefined || issue !== undefined ? violated : holds;
  const name = `${module} ${JSON.stringify(constants ?? {})} ${check}`;
  if (!expected)
    throw new Error(
      issue !== undefined && holds
        ? `${name} holds now: drop its \`issue\` (#${issue}) in scripts/specs.ts.`
        : `${name}${broken === undefined ? "" : " (broken on purpose)"}: unexpected result, status ${status}:\n${output}`,
    );
  const why =
    issue !== undefined
      ? `fails as #${issue} describes`
      : broken !== undefined
        ? "fails when broken on purpose"
        : `holds, ${/([\d,]+) distinct states found, 0 states/.exec(output)?.[1]} states`;
  return `${name}: ${why}`;
}

const queue = [...CASES.entries()];
const results: string[] = [];
const worker = async () => {
  for (let next = queue.shift(); next !== undefined; next = queue.shift())
    results[next[0]] = await verify(next[1]);
};
await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, worker));
console.log(results.join("\n"));
