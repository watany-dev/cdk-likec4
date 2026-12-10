import type { Template } from "./assembly.js";
import type { Element, Folded } from "./fold.js";
import { referencedIds } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Json } from "./ir.js";
import { attachRuleOf, matches } from "./registry.js";
import type { AttachRule } from "./registry.js";

interface Reference {
  readonly from: string;
  readonly key: string;
  readonly to: string;
}

/** Each logical id that `value` names, with the nearest property name above its intrinsic. */
function keyedIds(value: Json | undefined, key: string, found: Reference[], from: string): void {
  if (Array.isArray(value)) for (const item of value) keyedIds(item, key, found, from);
  else if (isJsonObject(value))
    for (const [name, inner] of Object.entries(value)) {
      if (name === "Ref" || name.startsWith("Fn::"))
        for (const to of referencedIds({ [name]: inner })) found.push({ from, key, to });
      else keyedIds(inner, name, found, from);
    }
}

const ownsFor = (rule: AttachRule, element: Element) =>
  attachRuleOf(element.primaryType) === undefined &&
  rule.owners.some((pattern) => matches(pattern, element.primaryType));

/**
 * Folds each accessory element into its one owner by `ATTACH_RULES`. Every decision reads the
 * folded elements as they came in, so the result does not depend on resource order.
 */
export function attach(folded: Folded, template: Template): Folded {
  const elementOf = folded.absorbedBy;
  const references: Reference[] = [];
  for (const resource of template.resources)
    keyedIds(resource.properties, "", references, resource.logicalId);

  const ownerOf = new Map<ConstructPath, ConstructPath>();
  for (const accessory of folded.elements) {
    const rule = attachRuleOf(accessory.primaryType);
    if (rule === undefined) continue;
    const linked = new Set(
      references.flatMap((ref) => {
        if (rule.outgoing?.includes(ref.key) && elementOf.get(ref.from) === accessory.path)
          return [elementOf.get(ref.to)];
        if (rule.incoming?.includes(ref.key) && elementOf.get(ref.to) === accessory.path)
          return [elementOf.get(ref.from)];
        return [];
      }),
    );
    const owners = folded.elements.filter(
      (element) => linked.has(element.path) && ownsFor(rule, element),
    );
    if (owners.length === 1) ownerOf.set(accessory.path, (owners[0] as Element).path);
  }

  const absorbedBy = new Map<string, ConstructPath>();
  for (const [id, path] of elementOf) absorbedBy.set(id, ownerOf.get(path) ?? path);
  const elements = folded.elements
    .filter((element) => !ownerOf.has(element.path))
    .map((owner): Element => {
      const absorbed = folded.elements.filter(
        (element) => ownerOf.get(element.path) === owner.path,
      );
      const types = [owner, ...absorbed].flatMap((element) => element.cfnTypes);
      return { ...owner, cfnTypes: [...new Set(types)].sort() };
    });
  return { stackPath: folded.stackPath, elements, absorbedBy };
}
