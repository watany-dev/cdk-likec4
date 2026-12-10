import type { Template } from "./assembly.js";
import type { Folded } from "./fold.js";
import { importKey, referencedIds } from "./infer-iam.js";
import { constructPath } from "./ir.js";
import type { ConstructPath } from "./ir.js";

export interface FoldedStack {
  readonly template: Template;
  readonly folded: Folded;
}

export interface ResolvedStack {
  readonly template: Template;
  /** Reference → full construct path of the element that inference attaches relations to. */
  readonly absorbedBy: ReadonlyMap<string, ConstructPath>;
}

/**
 * Each stack resolves its own logical ids, and the `importKey` of an export name to the producer
 * element when exactly one export in the assembly has that name and its value names exactly one
 * element of the exporting stack. Every other import stays unresolved.
 */
export function resolveStacks(stacks: readonly FoldedStack[]): ResolvedStack[] {
  const local = stacks.map(({ template, folded }) => ({
    template,
    absorbedBy: new Map(
      [...folded.absorbedBy].map(([id, path]) => [
        id,
        constructPath(`${folded.stackPath}/${path}`),
      ]),
    ),
  }));
  const exports = local.flatMap(({ template, absorbedBy }) =>
    template.exports.map(([name, value]) => ({ name, value, absorbedBy })),
  );
  const count = new Map<string, number>();
  for (const { name } of exports) count.set(name, (count.get(name) ?? 0) + 1);
  const imports = new Map<string, ConstructPath>();
  for (const { name, value, absorbedBy } of exports) {
    if (count.get(name) !== 1) continue;
    const elements = new Set(
      referencedIds(value)
        .map((id) => absorbedBy.get(id))
        .filter((element) => element !== undefined),
    );
    if (elements.size === 1) imports.set(importKey(name), [...elements][0] as ConstructPath);
  }
  return local.map(({ template, absorbedBy }) => ({
    template,
    absorbedBy: new Map([...absorbedBy, ...imports]),
  }));
}
