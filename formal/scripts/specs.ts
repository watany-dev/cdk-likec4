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
}

const ONE_STAGE = { Stages: 1, A: 3, O: 1, AnyOwner: false, Ordered: false, MaxRound: 6 };
const TWO_STAGES = { Stages: 2, A: 3, O: 1, AnyOwner: true, Ordered: true, MaxRound: 4 };
const FOUR_IN_CYCLES = { Stages: 1, A: 4, O: 0, AnyOwner: true, Ordered: false, MaxRound: 20 };
const TWO_STAGES_IN_CYCLES = { ...TWO_STAGES, A: 2, O: 2, Ordered: false };
const CASES: readonly Case[] = [
  { module: "Attach", constants: ONE_STAGE, check: "Terminates" },
  { module: "Attach", constants: ONE_STAGE, check: "OwnersStay" },
  {
    module: "Attach",
    constants: ONE_STAGE,
    check: "OwnersStay",
    broken: ["Final(u) == IF u \\in Acc /\\ owner[u] # 0 THEN owner[u] ELSE u", "Final(u) == u"],
  },
  { module: "Attach", constants: FOUR_IN_CYCLES, check: "Terminates" },
  {
    module: "Attach",
    constants: FOUR_IN_CYCLES,
    check: "Terminates",
    broken: ["cyclic' = cyclic \\cup", "cyclic' = cyclic \\cap"],
  },
  { module: "Attach", constants: TWO_STAGES, check: "Terminates" },
  { module: "Attach", constants: TWO_STAGES, check: "NeverCyclic" },
  { module: "Attach", constants: TWO_STAGES, check: "Agree" },
  { module: "Attach", constants: TWO_STAGES, check: "Maximal" },
  {
    module: "Attach",
    constants: TWO_STAGES,
    check: "Agree",
    broken: ["IF Cardinality(g) = 1 /\\ a \\notin g THEN", "IF a \\notin g /\\ g # {} THEN"],
  },
  { module: "Attach", constants: TWO_STAGES_IN_CYCLES, check: "Agree" },
  { module: "Links", check: "Ends", temporal: true },
  { module: "Links", check: "ExactlyOne" },
  {
    module: "Links",
    check: "ExactlyOne",
    broken: ["ELSE names[x]", "ELSE IF Cardinality(names[x]) = 1 THEN names[x] ELSE {}"],
  },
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
  const { module, constants, check, broken } = each;
  const { status, output } = await run(each);
  const violated =
    output.includes(`Invariant ${check} is violated`) ||
    output.includes(`Temporal property ${check} was violated`);
  const holds = status === 0 && output.includes("No error has been found");
  const expected = broken !== undefined ? violated : holds;
  const name = `${module} ${JSON.stringify(constants ?? {})} ${check}`;
  if (!expected)
    throw new Error(
      `${name}${broken === undefined ? "" : " (broken on purpose)"}: unexpected result, status ${status}:\n${output}`,
    );
  const why =
    broken !== undefined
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
