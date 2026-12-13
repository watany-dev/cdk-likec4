import { readAssembly } from "../src/core/assembly.js";
import { explainAssembly, explainIndexOf, generate, maskAccountIds } from "../src/core/index.js";
import type { GenerateInput } from "../src/core/index.js";
import { isAuxiliary } from "../src/core/registry.js";

const unquote = (text: string) => text.slice(1, -1).replaceAll("\\'", "'").replaceAll("\\\\", "\\");

interface WrittenRelation {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly via: string;
  readonly confidence: string;
  readonly evidence: readonly string[];
}

/** Elements (`<module>.<element>` → cdkPath) and relations as model.c4 writes them. */
export function written(model: string): {
  readonly elements: ReadonlyMap<string, string>;
  readonly relations: readonly WrittenRelation[];
} {
  const lines = model.slice(0, model.indexOf("\nviews {")).split("\n");
  const elements = new Map<string, string>();
  const relations: WrittenRelation[] = [];
  let module = "";
  let element: string | undefined;
  for (const [i, line] of lines.entries()) {
    const moduleHead = /^ {2}(\S+) = module /.exec(line);
    if (moduleHead !== null) module = moduleHead[1] as string;
    const elementHead = /^ {4}(\S+) = \S+ '/.exec(line);
    if (elementHead !== null) element = `${module}.${elementHead[1] as string}`;
    const path = /^ {8}cdkPath ('.*')$/.exec(line);
    if (path !== null && element !== undefined) elements.set(element, unquote(path[1] as string));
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
  return { elements, relations };
}

/**
 * INV-41 for one assembly: the problems found, empty when explain agrees with model.c4 and
 * explains every template resource exactly once.
 */
export function explainViolations(input: GenerateInput): string[] {
  const problems: string[] = [];
  const { model } = generate(input);
  const { elements, relations } = written(model);
  const index = explainIndexOf(input);
  if (index.elements.length !== elements.size)
    problems.push(`index has ${index.elements.length} elements, model.c4 ${elements.size}`);
  if (index.relations.length !== relations.length)
    problems.push(`index has ${index.relations.length} relations, model.c4 ${relations.length}`);
  for (const [id, path] of elements) {
    const lines = explainAssembly(input, [id]);
    if (lines[0] !== `element ${id}` || lines[1] !== `  cdkPath: ${path}`)
      problems.push(`explain ${id} starts ${JSON.stringify(lines.slice(0, 2))}`);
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
  const { stacks } = readAssembly(input.files);
  // A Service Catalog product's template is drawn only when it is a ProductStack's (INV-33).
  const drawnProducts = new Set(index.resources.map(({ file }) => file));
  const declared = stacks.flatMap(({ templates, products }) =>
    [
      ...templates,
      ...new Map(
        products.flatMap(({ loads }) =>
          loads === undefined || !drawnProducts.has(loads.file) ? [] : [[loads.file, loads]],
        ),
      ).values(),
    ].flatMap(({ file, template }) =>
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
