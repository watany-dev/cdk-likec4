import { extract } from "../src/core/extract.js";
import { fold } from "../src/core/fold.js";
import type { Folded } from "../src/core/fold.js";
import { CDK_PIPELINES_FQN, isAuxiliary, UNSPLIT_CONSTRUCT_FQNS } from "../src/core/registry.js";
import type { ConstructPath } from "../src/core/ir.js";
import { assembly, byLogicalId, onlyStack } from "./helpers.js";

/** A template resource by stack-relative construct path. Its logical id is `R<index>`. */
export interface PlacedResource {
  readonly path: string;
  readonly type: string;
}

export interface Violation {
  readonly inv: "INV-7" | "INV-10" | "INV-26" | "INV-54";
  readonly message: string;
}

const PRIMARY_CHILD_IDS = ["Resource", "Default"];

const covers = (ancestor: string, path: string) =>
  path === ancestor || path.startsWith(`${ancestor}/`);

const PROVIDER_FQN = UNSPLIT_CONSTRUCT_FQNS[0] as string;

/** The fold of `resources`, with `absorbedBy` keyed by logical id. */
export function foldPlaced(
  resources: readonly PlacedResource[],
  foldImpl = fold,
  providers: readonly string[] = [],
  pipelines: readonly string[] = [],
): Omit<Folded, "absorbedBy"> & { readonly absorbedBy: ReadonlyMap<string, ConstructPath> } {
  const { layout, tree, templates } = onlyStack(
    assembly(
      Object.fromEntries(resources.map((resource, i) => [`R${i}`, resource])),
      "S",
      Object.fromEntries([
        ...providers.map((path) => [path, PROVIDER_FQN]),
        ...pipelines.map((path) => [path, CDK_PIPELINES_FQN]),
      ]),
    ),
  );
  const model = extract(layout, tree, templates);
  const folded = foldImpl(model);
  return { ...folded, absorbedBy: byLogicalId(model, folded) };
}

export function unsplitOf(
  resources: readonly PlacedResource[],
  providers: readonly string[],
): string[] {
  return providers.filter((path) =>
    resources.some(
      (resource) => !isAuxiliary(resource.type) && resource.path.startsWith(`${path}/`),
    ),
  );
}

export function foldViolations(
  resources: readonly PlacedResource[],
  folded: ReturnType<typeof foldPlaced>,
  providers: readonly string[] = [],
  pipelines: readonly string[] = [],
): Violation[] {
  const violations: Violation[] = [];
  const inv7 = (message: string) => violations.push({ inv: "INV-7", message });
  const inv10 = (message: string) => violations.push({ inv: "INV-10", message });
  const inv26 = (message: string) => violations.push({ inv: "INV-26", message });
  const inv54 = (message: string) => violations.push({ inv: "INV-54", message });
  const name = (resource: PlacedResource, i: number) =>
    `R${i} (${resource.type} at ${resource.path})`;
  const paths: string[] = folded.elements.map((element) => element.path);

  paths.forEach((a, i) =>
    paths.forEach((b, j) => {
      if (i < j && a === b) inv7(`element ${a} appears twice`);
      if (a !== b && covers(a, b)) inv7(`element ${a} contains element ${b}`);
    }),
  );
  const ids = new Set(resources.map((_, i) => `R${i}`));
  for (const id of folded.absorbedBy.keys())
    if (!ids.has(id)) inv7(`absorbedBy names ${id}, which is not a resource`);

  const members = new Map<string, string[]>();
  resources.forEach((resource, i) => {
    const owner = folded.absorbedBy.get(`R${i}`);
    if (owner === undefined) {
      const around = paths.find((path) => covers(path, resource.path));
      if (!isAuxiliary(resource.type)) inv7(`${name(resource, i)} is in no element`);
      else if (around !== undefined)
        inv7(`${name(resource, i)} is dropped although element ${around} contains it`);
      return;
    }
    if (!paths.includes(owner))
      inv7(`${name(resource, i)} is absorbed by ${owner}, which is not an element`);
    else if (!covers(owner, resource.path))
      inv7(
        `${name(resource, i)} is absorbed by ${owner}, which is neither its path nor an ancestor`,
      );
    members.set(owner, [...(members.get(owner) ?? []), resource.type]);
  });
  for (const element of folded.elements) {
    const types = members.get(element.path) ?? [];
    if (!types.some((type) => !isAuxiliary(type)))
      inv7(`element ${element.path} absorbs no non-auxiliary resource`);
    const listed = element.cfnTypes.join(", ");
    const expected = [...new Set(types)].sort().join(", ");
    if (listed !== expected)
      inv7(`element ${element.path} lists cfnTypes [${listed}], not [${expected}]`);
  }

  const owners = new Map<string, string>();
  resources.forEach((resource, i) => {
    const cut = resource.path.lastIndexOf("/");
    if (cut === -1 || isAuxiliary(resource.type)) return;
    if (PRIMARY_CHILD_IDS.includes(resource.path.slice(cut + 1)))
      owners.set(resource.path.slice(0, cut), name(resource, i));
  });
  for (const [construct, primary] of owners)
    if (!paths.some((path) => covers(path, construct)))
      inv10(
        `construct ${construct} has the primary ${primary}, but no element is it or an ancestor`,
      );
  const unsplit = unsplitOf(resources, providers);
  for (const construct of unsplit)
    if (!paths.some((path) => covers(path, construct)))
      inv26(
        `Provider ${construct} has a non-auxiliary resource, but no element is it or an ancestor`,
      );
  const assets = unsplitOf(
    resources,
    pipelines.map((path) => `${path}/Assets`),
  );
  for (const construct of assets)
    if (!paths.some((path) => covers(path, construct)))
      inv54(
        `Assets ${construct} of CDK Pipelines has a non-auxiliary resource, but no element is it or an ancestor`,
      );
  const placed = new Map(resources.map((resource) => [resource.path, resource]));
  for (const path of paths) {
    const own = placed.get(path);
    if (
      !owners.has(path) &&
      !unsplit.includes(path) &&
      !assets.includes(path) &&
      (own === undefined || isAuxiliary(own.type))
    )
      inv10(
        `element ${path} is neither a construct with a non-auxiliary Resource or Default child, ` +
          "a Provider or the Assets of CDK Pipelines with a non-auxiliary resource below it, " +
          "nor a non-auxiliary resource",
      );
  }
  return violations;
}
