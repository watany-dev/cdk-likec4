import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface Case {
  readonly module: string;
  readonly constants?: Readonly<Record<string, number | boolean>>;
  readonly checks: readonly string[];
  /** Temporal properties instead of invariants. */
  readonly temporal?: true;
  /** One change that breaks the rule, as a negative control: the one check must then fail. */
  readonly broken?: readonly [find: string, replace: string];
}

const ONE_STAGE = { Stages: 1, A: 3, O: 1, AnyOwner: false, Ordered: false, MaxTotal: 5 };
const FOUR_IN_CYCLES = { Stages: 1, A: 4, O: 0, AnyOwner: true, Ordered: false, MaxTotal: 20 };
const TWO_STAGES = { Stages: 2, A: 3, O: 1, AnyOwner: true, Ordered: true, MaxTotal: 5 };
const TWO_STAGES_IN_CYCLES = { ...TWO_STAGES, A: 2, O: 2, Ordered: false };
const ANY_INPUT = ["Terminates", "OwnersStay", "Agree"];
const CASES: readonly Case[] = [
  { module: "Attach", constants: ONE_STAGE, checks: ANY_INPUT },
  { module: "Attach", constants: FOUR_IN_CYCLES, checks: ANY_INPUT },
  { module: "Attach", constants: TWO_STAGES_IN_CYCLES, checks: ANY_INPUT },
  {
    module: "Attach",
    constants: TWO_STAGES,
    checks: [...ANY_INPUT, "Maximal", "NeverCyclic"],
  },
  {
    module: "Attach",
    constants: TWO_STAGES,
    checks: ["Maximal"],
    broken: ["Final(u) == IF u \\in Acc /\\ owner[u] # 0 THEN owner[u] ELSE u", "Final(u) == u"],
  },
  {
    module: "Attach",
    constants: FOUR_IN_CYCLES,
    checks: ["Terminates"],
    broken: ["cyclic' = cyclic \\cup changed", "cyclic' = cyclic"],
  },
  {
    module: "Attach",
    constants: TWO_STAGES_IN_CYCLES,
    checks: ["Agree"],
    broken: ["IF Cardinality(g) = 1 /\\ a \\notin g THEN", "IF a \\notin g /\\ g # {} THEN"],
  },
  { module: "Links", checks: ["Ends"], temporal: true },
  { module: "Links", checks: ["ExactlyOne"] },
  {
    module: "Links",
    checks: ["ExactlyOne"],
    broken: ["ELSE names[x]", "ELSE IF Cardinality(names[x]) = 1 THEN names[x] ELSE {}"],
  },
];

const cli = resolve("node_modules/tla-ts/dist/cli.js");

async function run({ module, constants = {}, checks, temporal, broken }: Case) {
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
        ...checks.map((check) => `${temporal ? "PROPERTY" : "INVARIANT"} ${check}`),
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
  const { module, constants, checks, broken } = each;
  const { status, output } = await run(each);
  const violated = checks.some(
    (check) =>
      output.includes(`Invariant ${check} is violated`) ||
      output.includes(`Temporal property ${check} was violated`),
  );
  const holds = status === 0 && output.includes("No error has been found");
  const expected = broken !== undefined ? violated : holds;
  const name = `${module} ${JSON.stringify(constants ?? {})} ${checks.join(", ")}`;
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
