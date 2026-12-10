import { manifestWarnings, parseTemplate, parseTree, stackLayouts } from "./assembly.js";
import { attach } from "./attach.js";
import { resolveStacks } from "./cross-stack.js";
import { emit } from "./emit.js";
import { extract } from "./extract.js";
import { fold } from "./fold.js";
import { inferEvents } from "./infer-events.js";
import { inferIam } from "./infer-iam.js";
import { inferIntegrations } from "./infer-integrations.js";
import { inferNetwork } from "./infer-network.js";
import { inferRefs } from "./infer-refs.js";
import { hideInternal } from "./internal.js";
import type { Edge, Json } from "./ir.js";
import { maskAccountIds } from "./mask.js";

export { parseJson, stackLayouts } from "./assembly.js";
export type { StackLayout } from "./assembly.js";
export { firstDifferentLine } from "./diff.js";
export { compare } from "./emit.js";
export { InputError } from "./errors.js";
export { maskAccountIds } from "./mask.js";
export { oneLine } from "./one-line.js";

export interface GenerateInput {
  readonly manifest: Json;
  readonly tree: Json;
  /** Templates by `templateFile`, relative to the assembly directory. */
  readonly templates: Readonly<Record<string, Json>>;
}

export interface GenerateResult {
  /** Contents of `model.c4`. */
  readonly model: string;
  /** Sorted, distinct; for stderr, never part of the output. */
  readonly warnings: readonly string[];
}

function firstPerDirection(...groups: readonly (readonly Edge[])[]): Edge[] {
  const taken = new Set<string>();
  return groups.flat().filter((edge) => {
    const key = JSON.stringify([edge.from, edge.to]);
    return !taken.has(key) && taken.add(key);
  });
}

export function generate(input: GenerateInput): GenerateResult {
  const warnings = manifestWarnings(input.manifest);
  const layouts = stackLayouts(input.manifest);
  const tree = parseTree(input.tree);
  const stacks = layouts.map((layout) => {
    const template = hideInternal(
      layout.stackPath,
      tree,
      parseTemplate(input.templates[layout.templateFile], layout.templateFile),
    );
    return { template, folded: attach(fold(extract(layout, tree, template)), template) };
  });
  const resolved = resolveStacks(stacks);
  // For one direction, event sources win over integrations, integrations over IAM, IAM over
  // property references, and those over security group rules (medium confidence).
  const results = [inferEvents, inferIntegrations, inferIam, inferRefs, inferNetwork].flatMap(
    (infer) => resolved.map(({ template, absorbedBy }) => infer(template, absorbedBy)),
  );
  return {
    model: emit(
      stacks.map(({ folded }) => folded),
      firstPerDirection(...results.map((result) => result.edges)),
    ),
    warnings: [
      ...new Set(
        [...warnings, ...results.flatMap((result) => result.warnings)].map(maskAccountIds),
      ),
    ].sort(),
  };
}
