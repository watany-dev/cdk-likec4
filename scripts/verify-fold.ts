import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fold } from "../src/core/fold.js";
import { isAuxiliary } from "../src/core/registry.js";
import { foldPlaced, foldViolations } from "../tests/fold-contract.js";
import type { PlacedResource, Violation } from "../tests/fold-contract.js";

const MAX_NODES = Number(process.argv[2] ?? 5);
if (!Number.isInteger(MAX_NODES) || MAX_NODES < 2)
  throw new Error(
    "Usage: npm run verify:fold [-- <max construct-tree nodes, 2 or more, default 5>]",
  );
const CHILD_IDS = ["Resource", "Default", "Fn", "Fn2"];
const TYPES = ["AWS::IAM::Role", "AWS::SQS::Queue"];
if (TYPES.map(isAuxiliary).join() !== "true,false")
  throw new Error(
    `Pick one auxiliary and one non-auxiliary type; registry.ts now classifies ${TYPES.join(", ")} otherwise.`,
  );

const MUTANTS = [
  {
    name: "an auxiliary Resource/Default child makes its construct an element",
    find: "(resource) => resource !== undefined && !isAuxiliary(resource.type),",
    replace: "(resource) => resource !== undefined,",
    expect: "INV-7",
  },
  {
    name: "the innermost owner absorbs a resource",
    find: "for (let depth = 1; depth <= resource.segments.length; depth++) {",
    replace: "for (let depth = resource.segments.length; depth >= 1; depth--) {",
    expect: "INV-7",
  },
  {
    name: "standalone resources are never absorbed",
    find: "outermost(resource, (path) => isOwner(path) || standalone.has(path))",
    replace: "outermost(resource, isOwner)",
    expect: "INV-7",
  },
  {
    name: "auxiliary resources inside an element are dropped",
    find: "if (owner === undefined) continue;",
    replace: "if (owner === undefined || isAuxiliary(resource.type)) continue;",
    expect: "INV-7",
  },
  {
    name: "rule 1 is off: no construct owns its Resource/Default child",
    find: "const isOwner = (path: string) => primaryOf(path) !== undefined || unsplit.has(path);",
    replace: "const isOwner = (path: string) => unsplit.has(path);",
    expect: "INV-10",
  },
  {
    name: "a Provider splits like any construct",
    find: "const isOwner = (path: string) => primaryOf(path) !== undefined || unsplit.has(path);",
    replace: "const isOwner = (path: string) => primaryOf(path) !== undefined;",
    expect: "INV-26",
  },
  {
    name: "Default is not a primary child id",
    find: 'PRIMARY_CHILD_IDS: readonly string[] = ["Resource", "Default"];',
    replace: 'PRIMARY_CHILD_IDS: readonly string[] = ["Resource"];',
    expect: "INV-10",
  },
] as const;

function* forests(size: number, parent: string, ids = CHILD_IDS): Generator<PlacedResource[]> {
  const [id, ...rest] = ids;
  if (id === undefined) {
    if (size === 0) yield [];
    return;
  }
  yield* forests(size, parent, rest);
  for (let own = 1; own <= size; own++)
    for (const tree of trees(`${parent}${id}`, own))
      for (const others of forests(size - own, parent, rest)) yield [...tree, ...others];
}

function* trees(path: string, size: number): Generator<PlacedResource[]> {
  for (const children of forests(size - 1, `${path}/`)) {
    if (size > 1) yield children;
    for (const type of TYPES) yield [{ path, type }, ...children];
  }
}

function placementCount(maxNodes: number): number {
  const trees = [0];
  const forestsOf = [1];
  for (let n = 1; n <= maxNodes; n++) {
    trees[n] = n === 1 ? TYPES.length : (TYPES.length + 1) * (forestsOf[n - 1] ?? 0);
    let ways = [1];
    for (const _ of CHILD_IDS)
      ways = trees.map((_, m) =>
        ways.reduce(
          (sum, w, i) => (i > m ? sum : sum + w * (i === m ? 1 : (trees[m - i] ?? 0))),
          0,
        ),
      );
    forestsOf[n] = ways[n] ?? 0;
  }
  return forestsOf.reduce((sum, count) => sum + count, 0);
}

interface Counterexample {
  readonly resources: readonly PlacedResource[];
  readonly providers: readonly string[];
  readonly folded: ReturnType<typeof foldPlaced>;
  readonly violations: readonly Violation[];
}

/** Every construct whose id is `PROVIDER_ID`, on the second pass over the placements. */
const PROVIDER_ID = "Fn2";
function providersOf(resources: readonly PlacedResource[]): string[] {
  const paths = resources.flatMap((resource) =>
    resource.path.split("/").map((_, i, segments) => segments.slice(0, i + 1)),
  );
  return [
    ...new Set(paths.filter((segments) => segments.at(-1) === PROVIDER_ID).map((s) => s.join("/"))),
  ];
}

function search(foldImpl: typeof fold): { checked: number; counterexample?: Counterexample } {
  let checked = 0;
  for (const withProviders of [false, true])
    for (let size = 0; size <= MAX_NODES; size++)
      for (const resources of forests(size, "")) {
        checked++;
        const providers = withProviders ? providersOf(resources) : [];
        const folded = foldPlaced(resources, foldImpl, providers);
        const violations = foldViolations(resources, folded, providers);
        if (violations.length > 0)
          return { checked, counterexample: { resources, providers, folded, violations } };
      }
  return { checked };
}

function explain({ resources, providers, folded, violations }: Counterexample): string {
  return [
    "Counterexample with the fewest construct-tree nodes (paths are relative to stack S):",
    ...resources.map((resource, i) => `  R${i}  ${resource.type}  ${resource.path}`),
    ...providers.map((path) => `  Provider construct  ${path}`),
    "fold produced:",
    ...folded.elements.map(
      (element) => `  element ${element.path}  [${element.cfnTypes.join(", ")}]`,
    ),
    ...[...folded.absorbedBy].map(([id, path]) => `  absorbedBy ${id} -> ${path}`),
    "Violations:",
    ...violations.map((violation) => `  ${violation.inv}: ${violation.message}`),
  ].join("\n");
}

const started = performance.now();
const { checked, counterexample } = search(fold);
const seconds = ((performance.now() - started) / 1000).toFixed(1);
if (counterexample !== undefined) {
  console.error(
    `fold breaks the contract after ${checked} placements.\n${explain(counterexample)}`,
  );
  process.exit(1);
}
if (checked !== 2 * placementCount(MAX_NODES))
  throw new Error(`Enumerated ${checked} folds, expected 2 × ${placementCount(MAX_NODES)}.`);
console.log(
  `INV-7, INV-10 and INV-26 hold for all ${checked / 2} placements of up to ${MAX_NODES} ` +
    `construct-tree nodes (child ids ${CHILD_IDS.join(", ")}; one auxiliary and one non-auxiliary ` +
    `type), each folded once as plain constructs and once with every ${PROVIDER_ID} a Provider, ` +
    `in ${seconds}s.`,
);

const core = fileURLToPath(new URL("../src/core/", import.meta.url));
const source = readFileSync(join(core, "fold.ts"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "verify-fold-"));
try {
  for (const [index, mutant] of MUTANTS.entries()) {
    if (!source.includes(mutant.find))
      throw new Error(`Negative control "${mutant.name}" no longer matches src/core/fold.ts.`);
    const file = join(dir, `fold-${index}.ts`);
    const broken = source
      .replace(mutant.find, mutant.replace)
      .replaceAll(
        /from "\.\/([\w-]+)\.js"/g,
        (_, module: string) =>
          `from ${JSON.stringify(pathToFileURL(join(core, `${module}.ts`)).href)}`,
      );
    writeFileSync(file, broken);
    const mutantFold = ((await import(pathToFileURL(file).href)) as { fold: typeof fold }).fold;
    const found = search(mutantFold).counterexample;
    if (!found?.violations.some((violation) => violation.inv === mutant.expect))
      throw new Error(
        `Negative control "${mutant.name}" was not caught as ${mutant.expect}.` +
          (found === undefined ? "" : `\n${explain(found)}`),
      );
    const placed = [
      ...found.resources.map((resource) => `${resource.type} at ${resource.path}`),
      ...found.providers.map((path) => `Provider at ${path}`),
    ];
    console.log(
      `Negative control caught as ${mutant.expect}: ${mutant.name}. ` +
        `Counterexample: ${placed.join("; ")}.`,
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
