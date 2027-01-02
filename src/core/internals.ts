import type { CfnResource, StackTemplate, TreeNode } from "./assembly.js";
import { resourceLookup } from "./cross-stack.js";
import { isCustomResource } from "./custom-resources.js";
import type { Element, Folded } from "./fold.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Edge } from "./ir.js";
import { must } from "./must.js";
import { iconOf, isInternalConstruct } from "./registry.js";

const FUNCTION = "AWS::Lambda::Function";

export interface InternalsTemplate extends StackTemplate {
  /** The template's own construct, from `scopeTemplates`. */
  readonly root: TreeNode;
  /** Construct path of every resource, by logical id, from `scopeTemplates`. */
  readonly paths: ReadonlyMap<string, ConstructPath>;
  /** Logical ids that `hideInternal` hid from the template. */
  readonly hidden: ReadonlySet<string>;
}

export interface Internals {
  /** Elements of kind `internal`, by stack-relative path. */
  readonly elements: readonly Element[];
  /** Relations of a `ServiceToken`, each with an internal element at one end at least. */
  readonly edges: readonly Edge[];
  /** Stack-relative path of the internal element of each resource in one, by template file and logical id. */
  readonly members: ReadonlyMap<string, ReadonlyMap<string, ConstructPath>>;
}

/**
 * What runs at deploy time that the other views leave out. `templates` are the stack's templates as
 * synthesized, parents first as `scopeTemplates` orders them; `folded` is the stack with the accessories folded
 * that `attach` has folded so far.
 * - Each construct that `hideInternal` hides as a whole (a template root's child that
 *   `isInternalConstruct` accepts, such as an internal nested stack) and that holds a hidden
 *   resource is one element. Other hidden resources are not drawn.
 * - Each custom resource that no element absorbed joins the element at the outermost of its path
 *   and its ancestors that neither is nor holds the path of another element.
 * - A custom resource's `ServiceToken` that names a resource of another element gives a relation
 *   from the custom resource's element to that element, when one of them is internal.
 */
export function internals(folded: Folded, templates: readonly InternalsTemplate[]): Internals {
  const below = (path: ConstructPath | undefined) => must(path).slice(folded.stackPath.length + 1);
  const holders = templates.flatMap(({ root }) =>
    root.children
      .filter((child) => isInternalConstruct(child.id, child.fqn))
      .map((child) => `${below(child.path)}/`),
  );
  const typesAt = new Map<string, Set<string>>();
  const holderOf = new Map<string, string>();
  const members = new Map<string, Map<string, ConstructPath>>();
  const key = (file: string, logicalId: string) => JSON.stringify([file, logicalId]);
  const hold = (file: string, { logicalId, type }: CfnResource, at: string) => {
    holderOf.set(key(file, logicalId), at);
    members.set(
      file,
      (members.get(file) ?? new Map<string, ConstructPath>()).set(logicalId, constructPath(at)),
    );
    typesAt.set(at, (typesAt.get(at) ?? new Set()).add(type));
  };
  for (const { file, template, paths, hidden } of templates)
    for (const resource of template.resources) {
      if (!hidden.has(resource.logicalId)) continue;
      const path = below(paths.get(resource.logicalId));
      // Parents come first, so an internal nested stack wins over the internal constructs inside it.
      const holder = holders.find((prefix) => path.startsWith(prefix));
      if (holder !== undefined) hold(file, resource, holder.slice(0, -1));
    }
  const taken = [...folded.elements.map(({ path }) => path), ...typesAt.keys()];
  // No element is at a custom resource's path or its ancestors: `fold` would have absorbed it, and
  // `hideInternal` hides all below an internal construct.
  const free = (path: string) => !taken.some((other) => other.startsWith(`${path}/`));
  for (const { file, template, paths, hidden } of templates)
    for (const resource of template.resources) {
      const path = must(paths.get(resource.logicalId));
      if (!isCustomResource(resource.type) || hidden.has(resource.logicalId)) continue;
      if (folded.absorbedBy.has(path)) continue;
      const segments = below(path).split("/");
      const at = segments.map((_, depth) => segments.slice(0, depth + 1).join("/")).find(free);
      if (at !== undefined) hold(file, resource, at);
    }

  const pathOf = new Map(
    templates.flatMap(({ file, paths }) =>
      [...paths].map(([logicalId, path]) => [key(file, logicalId), path] as const),
    ),
  );
  const elementOf = (file: string, logicalId: string) =>
    holderOf.get(key(file, logicalId)) ??
    folded.absorbedBy.get(must(pathOf.get(key(file, logicalId))));
  const full = (path: string) => constructPath(`${folded.stackPath}/${path}`);
  const named = resourceLookup(templates);
  const relations = new Map<
    string,
    { readonly from: string; readonly to: string; readonly evidence: Set<string> }
  >();
  for (const { file, template } of templates)
    for (const resource of template.resources) {
      const from = elementOf(file, resource.logicalId);
      for (const { file: targetFile, resource: target } of named(
        file,
        resource.properties.ServiceToken,
      )) {
        const to = elementOf(targetFile, target.logicalId);
        // `generate` drops a relation into its own element.
        if (from === undefined || to === undefined) continue;
        if (!typesAt.has(from) && !typesAt.has(to)) continue;
        const pair = JSON.stringify([from, to]);
        const relation = relations.get(pair) ?? { from, to, evidence: new Set() };
        relation.evidence.add(`${resource.logicalId}: ${resource.type}`);
        relations.set(pair, relation);
      }
    }

  return {
    elements: [...typesAt].map(([path, types]): Element => {
      const cfnTypes = [...types].sort();
      const primaryType = types.has(FUNCTION) ? FUNCTION : must(cfnTypes[0]);
      return {
        path: constructPath(path),
        primaryType,
        kind: "internal",
        icon: iconOf(primaryType),
        cfnTypes,
      };
    }),
    edges: [...relations.values()].map(({ from, to, evidence }): Edge => ({
      from: full(from),
      to: full(to),
      kind: "invoke",
      via: "service-token",
      confidence: "high",
      evidence: [...evidence].sort(),
    })),
    members,
  };
}
