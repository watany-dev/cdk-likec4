import { manifestWarnings, parseTemplate, parseTree, stackLayouts } from "./assembly.js";
import type { StackLayout } from "./assembly.js";
import { emit } from "./emit.js";
import { extract } from "./extract.js";
import { fold } from "./fold.js";
import { inferEvents } from "./infer-events.js";
import { inferIam } from "./infer-iam.js";
import { inferIntegrations } from "./infer-integrations.js";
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
  const [layout] = stackLayouts(input.manifest) as [StackLayout];
  const template = parseTemplate(input.templates[layout.templateFile], layout.templateFile);
  const folded = fold(extract(layout, parseTree(input.tree), template));
  const iam = inferIam(template, folded.absorbedBy);
  const events = inferEvents(template, folded.absorbedBy);
  const integrations = inferIntegrations(template, folded.absorbedBy);
  return {
    model: emit(folded, firstPerDirection(events.edges, integrations.edges, iam.edges)),
    warnings: [
      ...new Set(
        [...warnings, ...iam.warnings, ...events.warnings, ...integrations.warnings].map(
          maskAccountIds,
        ),
      ),
    ].sort(),
  };
}
