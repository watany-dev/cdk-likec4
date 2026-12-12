import type { Template } from "./assembly.js";
import type { Element, Folded } from "./fold.js";
import { referencedIds } from "./infer-iam.js";
import { isJsonObject } from "./ir.js";
import type { ConstructPath, Json } from "./ir.js";
import { attachRuleOf, matches } from "./registry.js";
import type { AttachRule } from "./registry.js";

export interface Reference {
  readonly from: string;
  readonly key: string;
  readonly to: string;
}

const LEAF_INTRINSICS = new Set(["Ref", "Fn::GetAtt", "Fn::Sub"]);

/** A target that runs an ECS task (EventBridge rule, Scheduler schedule) and the task it runs. */
const RUNS_TASK = "EcsParameters";
const TASK = "TaskDefinitionArn";

/**
 * Each logical id that `value` names, with the nearest property name above it. Other intrinsics
 * (`Fn::Join`, `Fn::If`, ...) keep the name of the property that holds them. Inside `EcsParameters`
 * the other settings belong to the task, so their references come from its one task definition.
 */
export function keyedIds(
  value: Json | undefined,
  key: string,
  found: Reference[],
  from: string,
): void {
  if (Array.isArray(value)) for (const item of value) keyedIds(item, key, found, from);
  else if (isJsonObject(value))
    for (const [name, inner] of Object.entries(value)) {
      if (LEAF_INTRINSICS.has(name))
        for (const to of referencedIds({ [name]: inner })) found.push({ from, key, to });
      else if (name === RUNS_TASK && isJsonObject(inner)) {
        const [task, ...more] = referencedIds(inner[TASK]);
        const runner = task !== undefined && more.length === 0 ? task : from;
        for (const [setting, part] of Object.entries(inner))
          keyedIds(part, setting, found, setting === TASK ? from : runner);
      } else keyedIds(inner, name.startsWith("Fn::") ? key : name, found, from);
    }
}

const ownsFor = (rule: AttachRule, element: Element) =>
  rule.owners.some((pattern) => matches(pattern, element.primaryType));

export interface TemplatePaths {
  readonly template: Template;
  /** Construct path of each resource node of the template, by logical id. */
  readonly paths: ReadonlyMap<string, ConstructPath>;
}

/**
 * Folds each accessory element into its one owner by `ATTACH_RULES`. Every decision reads the
 * folded elements as they came in, so the result does not depend on resource order. References
 * count within one template; a reference that crosses into a nested stack makes no user.
 */
export function attach(folded: Folded, templates: readonly TemplatePaths[]): Folded {
  const elementOf = folded.absorbedBy;
  const references: Reference[] = [];
  for (const { template, paths } of templates) {
    const found: Reference[] = [];
    for (const resource of template.resources)
      keyedIds(resource.properties, "", found, resource.logicalId);
    for (const { from, key, to } of found) {
      const [fromPath, toPath] = [paths.get(from), paths.get(to)];
      if (fromPath !== undefined && toPath !== undefined)
        references.push({ from: fromPath, key, to: toPath });
    }
  }

  const byPath = new Map(folded.elements.map((element) => [element.path, element]));
  const elementAt = (path: string) =>
    byPath.get(elementOf.get(path as ConstructPath) as ConstructPath);
  const chosen = new Map<ConstructPath, ConstructPath>();
  for (const accessory of folded.elements) {
    const rule = attachRuleOf(accessory.primaryType);
    if (rule === undefined) continue;
    const users = new Set<Element | undefined>();
    for (const { from, key, to } of references) {
      if (rule.incoming?.includes(key) && elementAt(to) === accessory) users.add(elementAt(from));
      const target = elementAt(to);
      if (rule.outgoing?.includes(key) && elementAt(from) === accessory && target !== undefined)
        if (ownsFor(rule, target)) users.add(target);
    }
    users.delete(undefined);
    users.delete(accessory);
    const [owner, ...others] = users;
    if (others.length === 0 && owner !== undefined && ownsFor(rule, owner))
      chosen.set(accessory.path, owner.path);
  }
  // An accessory whose one user folds away itself stays an element.
  const ownerOf = new Map([...chosen].filter(([, owner]) => !chosen.has(owner)));

  const absorbedBy = new Map<ConstructPath, ConstructPath>();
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
