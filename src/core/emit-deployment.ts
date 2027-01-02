import { compare } from "./compare.js";
import { mask, quote, resolvable } from "./emit-shared.js";
import type { End } from "./emit-shared.js";
import { SPLIT_VIEWS } from "./emit-views.js";
import { InputError } from "./errors.js";
import type { ConstructPath } from "./ir.js";
import { maskAccountIds } from "./mask.js";
import { must } from "./must.js";
import { toId } from "./naming.js";
import type { ElementKind } from "./registry.js";

/**
 * The name of the deployment instance of an element in a container. LikeC4 names an unnamed
 * instance by the element's last id segment, which another element of the stack can share.
 */
export const instanceName = (id: string) => id.replaceAll(".", "_");

/** One stack of the cloud assembly as one Stage, or the app outside Stages, deploys it; given in stack path order. */
export interface Placement {
  /** The innermost Stage around the stack, absent outside Stages. */
  readonly stagePath?: ConstructPath | undefined;
  /** The stack's construct path with its Stage. */
  readonly cdkPath: ConstructPath;
  /** The stack path of its module in the logical model. */
  readonly stackPath: ConstructPath;
  readonly stackName: string;
  readonly account?: string | undefined;
  readonly region?: string | undefined;
  /** Construct paths in the logical model of the elements that the stack holds. */
  readonly elements: readonly ConstructPath[];
}

/** The environment of the stacks outside Stages. */
const DEFAULT_ENVIRONMENT = "default";

/** The deployment node of one Stage, or of the stacks outside Stages, with its stacks by region. */
interface Environment {
  readonly id: string;
  /** Masked; absent outside Stages. */
  readonly stagePath: ConstructPath | undefined;
  /** In region order; the stacks without a resolved region first, under `undefined`. */
  readonly regions: readonly (readonly [string | undefined, readonly Placement[]])[];
}

/** What the writer needs of a stack's module in the logical model. */
type ModuleOf = ReadonlyMap<ConstructPath, { readonly id: string; readonly title: string }>;

/**
 * The environments of the placements, `default` (no Stage path) first, then the Stages in construct
 * path order; throws when a node id names two Stages, a view of the logical model, or a region and
 * a stack beside it.
 */
function resolveEnvironments(
  placements: readonly Placement[],
  moduleOf: ModuleOf,
  viewNames: ReadonlySet<string>,
): Environment[] {
  const environments = new Map<
    string,
    { stagePath: ConstructPath | undefined; stacks: Placement[] }
  >();
  for (const placement of placements) {
    const stagePath = placement.stagePath === undefined ? undefined : mask(placement.stagePath);
    const id = stagePath === undefined ? DEFAULT_ENVIRONMENT : toId(stagePath);
    const environment = environments.get(id) ?? { stagePath, stacks: [] };
    const which = (path: ConstructPath | undefined) =>
      path === undefined ? "stacks outside Stages" : `Stage ${path}`;
    if (environment.stagePath !== stagePath)
      throw new InputError(
        `Both ${which(environment.stagePath)} and ${which(stagePath)} have the LikeC4 deployment node id ${id}.`,
        "Rename the Stage; ids are never numbered because numbering would change with Stage order.",
      );
    if (viewNames.has(id))
      throw new InputError(
        `${stagePath === undefined ? "The stacks outside Stages have" : `Stage ${stagePath} has`} ` +
          `the LikeC4 deployment node id ${id}, which names a view of the logical model.`,
        stagePath === undefined
          ? `Rename the stack whose module id is ${id}.`
          : "Rename the Stage.",
      );
    environment.stacks.push(placement);
    environments.set(id, environment);
  }
  return [...environments]
    .sort(([, a], [, b]) => compare(a.stagePath ?? "", b.stagePath ?? ""))
    .map(([id, { stagePath, stacks }]) => ({
      id,
      stagePath,
      regions: resolveRegions(stacks, moduleOf),
    }));
}

/** The stacks of an environment by region; throws when a stack beside a region has the region's id. */
function resolveRegions(stacks: readonly Placement[], moduleOf: ModuleOf): Environment["regions"] {
  const byRegion = new Map<string | undefined, Placement[]>();
  for (const stack of stacks)
    byRegion.set(stack.region, [...(byRegion.get(stack.region) ?? []), stack]);
  const regions = [...byRegion].sort(([a], [b]) => compare(a ?? "", b ?? ""));
  for (const [region] of regions) {
    const clash = (byRegion.get(undefined) ?? []).find(
      (stack) => region !== undefined && must(moduleOf.get(stack.stackPath)).id === toId(region),
    );
    if (clash !== undefined)
      throw new InputError(
        `Stack ${mask(clash.cdkPath)} has the LikeC4 id ${toId(must(region))}, which names the ` +
          `node of the region ${region} beside it.`,
        "Rename the stack, or give it a region.",
      );
  }
  return regions;
}

/**
 * The `deployment` block and one deployment view per environment: a Stage is a node of kind
 * `environment`, each of its stacks a node of kind `cfnStack` with an `instanceOf` per element.
 */
export function deploymentLines(
  placements: readonly Placement[],
  moduleOf: ModuleOf,
  ends: ReadonlyMap<ConstructPath, End>,
  viewNames: ReadonlySet<string>,
) {
  const environments = resolveEnvironments(placements, moduleOf, viewNames);
  const warnings = new Set<string>();
  const model: string[] = [];
  const views: string[] = [];
  for (const { id, stagePath, regions } of environments) {
    const title = stagePath?.split("/").at(-1) ?? DEFAULT_ENVIRONMENT;
    const placed = new Set<ElementKind>();
    const nodes = [id];
    model.push(
      "",
      `  ${id} = environment ${quote(title)} {`,
      "    #generated",
      ...(stagePath === undefined
        ? []
        : ["    metadata {", `      cdkPath ${quote(stagePath)}`, "    }"]),
    );
    // A region node holds the stacks of one resolved region; the rest sit in the environment.
    for (const [region, inRegion] of regions) {
      const indent = region === undefined ? "    " : "      ";
      if (region !== undefined) {
        nodes.push(`${id}.${toId(region)}`);
        model.push("", `    ${toId(region)} = region ${quote(region)} {`, "      #generated");
      }
      for (const stack of inRegion) {
        const module = must(moduleOf.get(stack.stackPath));
        // `.*` draws every instance of the stack; `.**` draws only those with a relation in the
        // view, and is all a stack gets that the view cannot name.
        const node = `${id}.${region === undefined ? "" : `${toId(region)}.`}${module.id}`;
        if (resolvable(node)) nodes.push(node, `${node}.*`);
        const instances = stack.elements
          .map((path) => must(ends.get(path)))
          .filter((end) => {
            placed.add(must(end.kind));
            if (resolvable(`${end.module}.${end.id}`)) return true;
            warnings.add(
              `Construct ${end.path} has the LikeC4 id ${end.id}, which instanceOf cannot reference, ` +
                "so the deployment model leaves it out. Rename the construct so that its " +
                "stack-relative path starts with a letter.",
            );
            return false;
          })
          .map((end) => ({ ref: `${end.module}.${end.id}`, id: must(end.id) }))
          .sort((a, b) => compare(a.ref, b.ref))
          .map(({ ref, id: instance }) =>
            instance.includes(".")
              ? `${instanceName(instance)} = instanceOf ${ref}`
              : `instanceOf ${ref}`,
          );
        model.push(
          "",
          ...[
            `${module.id} = cfnStack ${quote(module.title)} {`,
            "  #generated",
            "  metadata {",
            `    cdkPath ${quote(mask(stack.cdkPath))}`,
            `    stackName ${quote(maskAccountIds(stack.stackName))}`,
            ...(stack.account === undefined
              ? []
              : [`    account ${quote(maskAccountIds(stack.account))}`]),
            "  }",
            ...instances.map((instance) => `  ${instance}`),
            "}",
          ].map((line) => indent + line),
        );
      }
      if (region !== undefined) model.push("    }");
    }
    model.push("  }");
    views.push(
      "",
      `  deployment view ${id} {`,
      `    title ${quote(title)}`,
      // LikeC4 leaves out a node with only one child unless the view names it.
      "    include",
      ...[...nodes, `${id}.**`].map(
        (node, index, all) => `      ${node}${index < all.length - 1 ? "," : ""}`,
      ),
      // Alarms and keys keep their own views, as in the views of the logical model.
      ...SPLIT_VIEWS.filter(({ kind }) => placed.has(kind)).map(
        ({ kind }) => `    exclude * where kind is ${kind}`,
      ),
      "  }",
    );
  }
  return {
    model: model.length === 0 ? [] : ["deployment {", ...model.slice(1), "}", ""],
    views,
    kinds:
      environments.length === 0
        ? []
        : [
            "  deploymentNode environment",
            ...(environments.some(({ regions }) => regions.some(([region]) => region !== undefined))
              ? ["  deploymentNode region"]
              : []),
            "  deploymentNode cfnStack",
          ],
    warnings: [...warnings],
  };
}
