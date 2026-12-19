import { parseTree, readAssembly } from "../src/core/assembly.js";
import { withProducts } from "../src/core/extract.js";
import {
  explainAssembly as explainWith,
  explainIndexOf,
  generate,
  maskAccountIds,
} from "../src/core/index.js";
import type { Config } from "../src/core/index.js";
import type { GenerateInput } from "../src/core/index.js";
import { isAuxiliary } from "../src/core/registry.js";
import { logicalPart } from "./helpers.js";

const unquote = (text: string) => text.slice(1, -1).replaceAll("\\'", "'").replaceAll("\\\\", "\\");

interface WrittenRelation {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly via: string;
  readonly confidence: string;
  readonly evidence: readonly string[];
}

function parseModelC4(model: string): {
  readonly cdkPathById: ReadonlyMap<string, string>;
  readonly containers: ReadonlyMap<string, string>;
  readonly relations: readonly WrittenRelation[];
} {
  const lines = model.slice(0, model.indexOf("\nviews {")).split("\n");
  const cdkPathById = new Map<string, string>();
  const containers = new Map<string, string>();
  const relations: WrittenRelation[] = [];
  let module = "";
  let container = "";
  let element: string | undefined;
  for (const [i, line] of lines.entries()) {
    const moduleHead = /^ {2}(\S+) = module /.exec(line);
    if (moduleHead !== null) module = moduleHead[1] as string;
    const containerHead = /^ {4}(\S+) = module '/.exec(line);
    const elementHead = /^ {4}(\S+) = \S+ '/.exec(line);
    const innerHead = /^ {6}(\S+) = \S+ '/.exec(line);
    if (containerHead !== null) {
      container = `${module}.${containerHead[1] as string}`;
      element = undefined;
    } else if (elementHead !== null) element = `${module}.${elementHead[1] as string}`;
    else if (innerHead !== null) element = `${container}.${innerHead[1] as string}`;
    const path = /^ +cdkPath ('.*')$/.exec(line);
    if (path !== null && line.startsWith("        "))
      if (element === undefined) containers.set(container, unquote(path[1] as string));
      else cdkPathById.set(element, unquote(path[1] as string));
    const relation = /^( +)(\S+) -\[(\w+)\]-> (\S+) \{$/.exec(line);
    if (relation === null) continue;
    const inner = (relation[1] as string).length === 4;
    const end = (ref: string) => (inner ? `${module}.${ref}` : ref);
    const metadata: string[] = [];
    for (let j = i + 2; !/^ +\}$/.test(lines[j] as string); j++)
      metadata.push((lines[j] as string).trim());
    const values = (key: string) =>
      metadata
        .filter((each) => each.startsWith(`${key} `))
        .map((each) => unquote(each.slice(key.length + 1)));
    relations.push({
      from: end(relation[2] as string),
      to: end(relation[4] as string),
      kind: relation[3] as string,
      via: values("via")[0] as string,
      confidence: values("confidence")[0] as string,
      evidence: values("evidence"),
    });
  }
  return { cdkPathById, containers, relations };
}

export function explainViolations(input: GenerateInput, config?: Config): string[] {
  const problems: string[] = [];
  const explainAssembly = (input: GenerateInput, args: readonly string[]) =>
    explainWith(input, args, config);
  const { model } = generate(input, config);
  const { cdkPathById, containers, relations } = parseModelC4(logicalPart(model));
  const index = explainIndexOf(input, config);
  if (index.elements.length !== cdkPathById.size)
    problems.push(`index has ${index.elements.length} elements, model.c4 ${cdkPathById.size}`);
  if (index.relations.length !== relations.length)
    problems.push(`index has ${index.relations.length} relations, model.c4 ${relations.length}`);
  for (const [id, path] of cdkPathById) {
    const lines = explainAssembly(input, [id]);
    if (lines[0] !== `element ${id}` || lines[1] !== `  cdkPath: ${path}`)
      problems.push(`explain ${id} starts ${JSON.stringify(lines.slice(0, 2))}`);
  }
  for (const [id, path] of containers) {
    const lines = explainAssembly(input, [id]);
    if (lines[0] !== `module ${id}` || lines[1] !== `  cdkPath: ${path}`)
      problems.push(`explain ${id} starts ${JSON.stringify(lines.slice(0, 2))}`);
  }
  for (const module of [
    ...index.modules.filter(({ of }) => of === undefined).map(({ id }) => id),
    ...containers.keys(),
  ]) {
    const written = [...cdkPathById.keys()].filter((id) => id.startsWith(`${module}.`));
    const lines = explainAssembly(input, [module]);
    const listed = lines.slice(lines.findIndex((line) => line.startsWith("  elements (")) + 1);
    if (JSON.stringify(listed) !== JSON.stringify(written.map((id) => `    ${id}`)))
      problems.push(
        `explain ${module} lists ${JSON.stringify(listed)}, model.c4 ${JSON.stringify(written)}`,
      );
  }
  for (const [what, ends] of [
    ["module", index.modules],
    ["element", index.elements],
  ] as const)
    for (const end of ends) {
      const query = maskAccountIds(end.path);
      if (query === end.path) continue;
      const named = ends
        .filter(({ path, fullPaths }) =>
          [path, ...fullPaths].some((each) => maskAccountIds(each) === query),
        )
        .map(({ id }) => id);
      let shown: string;
      try {
        shown = explainAssembly(input, [query])[0] as string;
      } catch (error) {
        shown = error instanceof Error ? error.message : String(error);
      }
      const expected =
        named.length === 1
          ? `${what} ${end.id}`
          : `${JSON.stringify(query)} names ${named.length} ${what}s whose paths differ only in ` +
            `account IDs: ${named.join(", ")}.\nFix: Pass the id from model.c4, or write the ` +
            "account ID in the path instead of ************.";
      if (shown !== expected)
        problems.push(`explain ${query} gives ${JSON.stringify(shown)}, not ${expected}`);
    }
  for (const relation of relations) {
    const lines = explainAssembly(input, [relation.from, relation.to]);
    const expected = [
      `relation ${relation.from} -[${relation.kind}]-> ${relation.to}`,
      `  via: ${relation.via}`,
      `  confidence: ${relation.confidence}`,
      "  evidence:",
      ...relation.evidence.map((evidence) => `    - ${evidence}`),
    ];
    const shown = lines.filter((line) => !line.startsWith("      "));
    if (JSON.stringify(shown) !== JSON.stringify(expected))
      problems.push(`explain ${relation.from} ${relation.to} gives ${JSON.stringify(shown)}`);
  }
  const assembly = readAssembly(input.files);
  const tree = parseTree(assembly.tree);
  // withProducts decides which product templates are drawn (INV-33), before explain sees them.
  const declared = assembly.stacks.flatMap((stack) =>
    withProducts(tree, stack).templates.flatMap(({ file, template }) =>
      template.resources.map((resource) => ({ file, ...resource })),
    ),
  );
  const key = (file: string, logicalId: string) => JSON.stringify([file, logicalId]);
  const explained = new Map<string, number>();
  for (const resource of index.resources) {
    const at = key(resource.file, resource.logicalId);
    explained.set(at, (explained.get(at) ?? 0) + 1);
  }
  const ids = new Set(index.elements.map((element) => element.path));
  for (const resource of declared) {
    const count = explained.get(key(resource.file, resource.logicalId)) ?? 0;
    if (count !== 1)
      problems.push(`${resource.file} ${resource.logicalId} is explained ${count} times`);
  }
  if (index.resources.length !== declared.length)
    problems.push(
      `index has ${index.resources.length} resources, the templates ${declared.length}`,
    );
  for (const resource of index.resources) {
    const { fate } = resource;
    if (fate.drawn === "element" && !ids.has(fate.element))
      problems.push(`${resource.logicalId} is drawn in ${fate.element}, which is no element`);
    if (fate.drawn === "auxiliary" && !isAuxiliary(resource.type))
      problems.push(`${resource.logicalId} (${resource.type}) is not auxiliary but not drawn`);
    if (fate.drawn !== "element") continue;
    const element = index.elements.find((each) => each.path === fate.element);
    const listing = explainAssembly(input, [element?.id as string]);
    const shown = maskAccountIds(`    ${resource.logicalId} ${resource.type} at `);
    if (!listing.some((line) => line.startsWith(shown)))
      problems.push(`explain ${element?.id} does not list ${resource.logicalId}`);
  }
  return problems;
}
