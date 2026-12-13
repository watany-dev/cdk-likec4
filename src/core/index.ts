import { manifestWarnings, parseTree, readAssembly } from "./assembly.js";
import type { AssemblyFiles, StackLayout, TreeNode } from "./assembly.js";
import { attach } from "./attach.js";
import { resolveStacks } from "./cross-stack.js";
import { compare, emit } from "./emit.js";
import { extract, resourcePaths, scopeTemplates, withProducts } from "./extract.js";
import { fold } from "./fold.js";
import type { Element, Folded } from "./fold.js";
import { inferPipelineActions } from "./infer-deploy.js";
import { inferEvents } from "./infer-events.js";
import { inferIam } from "./infer-iam.js";
import type { InferResult, LibraryIam } from "./infer-iam.js";
import { inferIntegrations } from "./infer-integrations.js";
import { inferNetwork } from "./infer-network.js";
import { creditLogGroupsToSoleWriter, inferMetrics } from "./infer-metrics.js";
import { inferRefs } from "./infer-refs.js";
import { hideInternal, libraryIam, pipelineByDefaultPolicy } from "./internal.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Edge } from "./ir.js";
import { InputError } from "./errors.js";
import { maskAccountIds } from "./mask.js";
import { nameLookup } from "./names.js";
import type { Place } from "./names.js";
import { isInternalConstruct } from "./registry.js";

export { missingFiles, parseJson } from "./assembly.js";
export type { AssemblyFiles } from "./assembly.js";
export { firstDifferentLine } from "./diff.js";
export { compare } from "./emit.js";
export { InputError } from "./errors.js";
export { maskAccountIds } from "./mask.js";
export { oneLine } from "./one-line.js";

export interface GenerateInput {
  /** At least every file that `missingFiles` asks for. */
  readonly files: AssemblyFiles;
}

export interface GenerateResult {
  /** Contents of `model.c4`. */
  readonly model: string;
  /** Sorted, distinct; for stderr, never part of the output. */
  readonly warnings: readonly string[];
  /**
   * Sorted, distinct, and none of `warnings`: the warnings that `warnings` sums up in a line each,
   * for `--verbose`.
   */
  readonly unlisted: readonly string[];
}

const RANK: Readonly<Record<Edge["confidence"], number>> = { high: 0, medium: 1, low: 2 };

/**
 * Edges in priority order; of each direction the first edge of the highest confidence wins, and
 * later edges of the same kind and `via` add their evidence to it.
 */
function onePerDirection(edges: readonly Edge[]): Edge[] {
  const taken = new Map<string, Edge>();
  const ranked = [...edges].sort((a, b) => RANK[a.confidence] - RANK[b.confidence]);
  for (const edge of ranked) {
    const key = JSON.stringify([edge.from, edge.to]);
    const kept = taken.get(key);
    if (kept === undefined) taken.set(key, edge);
    else if (kept.kind === edge.kind && kept.via === edge.via)
      taken.set(key, {
        ...kept,
        evidence: [...new Set([...kept.evidence, ...edge.evidence])].sort(compare),
      });
  }
  return [...taken.values()];
}

/**
 * Stacks with the same path below their Stage are one stack of the logical model: its elements are
 * the union over the Stages. Returns the merged stacks by stack path, and each element's logical
 * construct path by its full one.
 */
function mergeStages(stacks: readonly { layout: StackLayout; folded: Folded }[]) {
  const merged = new Map<ConstructPath, Map<ConstructPath, Element>>();
  // A Stage's stack name holds the Stage name, which the logical model leaves out (INV-21).
  const stackNames = new Map<ConstructPath, string>();
  const firstFullPath = new Map<ConstructPath, string>();
  const logical = new Map<ConstructPath, ConstructPath>();
  for (const { layout, folded } of stacks) {
    const { stagePath, stackName } = layout;
    const stackPath = constructPath(
      stagePath === undefined ? folded.stackPath : folded.stackPath.slice(stagePath.length + 1),
    );
    if (stagePath === undefined && stackName !== undefined) stackNames.set(stackPath, stackName);
    logical.set(folded.stackPath, stackPath);
    const elements = merged.get(stackPath) ?? new Map();
    merged.set(stackPath, elements);
    for (const element of folded.elements) {
      const full = `${folded.stackPath}/${element.path}`;
      const other = elements.get(element.path);
      const path = constructPath(`${stackPath}/${element.path}`);
      if (other !== undefined && (other.kind !== element.kind || other.icon !== element.icon))
        throw new InputError(
          `Constructs ${firstFullPath.get(path)} and ${full} are one element of the logical model, but their ` +
            "primary resources give different kinds or icons.",
          "Give the construct the same primary resource type in every Stage, or rename it in one Stage.",
        );
      logical.set(constructPath(full), path);
      if (other === undefined) firstFullPath.set(path, full);
      elements.set(element.path, {
        ...element,
        cfnTypes: [...new Set([...(other?.cfnTypes ?? []), ...element.cfnTypes])].sort(compare),
      });
    }
  }
  return {
    stacks: [...merged]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([stackPath, elements]) => ({
        stackPath,
        stackName: stackNames.get(stackPath),
        elements: [...elements.values()].sort((a, b) => (a.path < b.path ? -1 : 1)),
      })),
    logical,
  };
}

function cdkPipelinesSummary(
  warnings: readonly (readonly [pipeline: ConstructPath, warning: string])[],
): string[] {
  const byPipeline = new Map<ConstructPath, Set<string>>();
  for (const [pipeline, warning] of warnings)
    byPipeline.set(pipeline, (byPipeline.get(pipeline) ?? new Set()).add(maskAccountIds(warning)));
  return [...byPipeline].map(
    ([pipeline, distinct]) =>
      `CDK Pipelines ${pipeline}: IAM warnings on the roles it creates are not listed (${distinct.size}); ` +
      "they come from its own policies, and from any statement your code adds to those roles " +
      "(rolePolicy, addToRolePolicy, grants, dockerCredentials).",
  );
}

function unlistedSummary(library: number, keys: number): string[] {
  const lines: string[] = [];
  if (library > 0)
    lines.push(
      `IAM warnings on roles that library constructs create are not listed (${library}); ` +
        'their statements name no specific resource (Resource "*" for actions that take no ' +
        "resource, or ARNs with a wildcard in the resource name). They come from the constructs, " +
        "and from any such statement your code adds to those roles (addToRolePolicy, " +
        "rolePolicyStatements, grants). Run with --verbose to list them.",
    );
  if (keys > 0)
    lines.push(
      `References to AWS managed KMS keys (alias/aws/*) are not listed (${keys}); ` +
        "those keys are in no stack. Run with --verbose to list them.",
    );
  return lines;
}

export function generate(input: GenerateInput): GenerateResult {
  const assembly = readAssembly(input.files);
  const warnings = assembly.manifests.flatMap(manifestWarnings);
  const tree = parseTree(assembly.tree);
  const pipelinePolicies = new Map<string, ReadonlyMap<string, ConstructPath | undefined>>();
  const libraries = new Map<string, LibraryIam>();
  const drawn = assembly.stacks.map((stack) => ({
    layout: stack.layout,
    ...withProducts(tree, stack),
  }));
  const stacks = drawn.map(({ layout, templates }) => {
    const roots = scopeTemplates(layout, tree, templates).map(({ root }) => root);
    const internalNestedStacks = roots.flatMap((root) =>
      root.children
        .filter((child) => isInternalConstruct(child.id, child.fqn))
        .map((child) => `${child.path}/`),
    );
    const hidesAll = templates.map((_, index) =>
      internalNestedStacks.some((prefix) =>
        `${(roots[index] as TreeNode).path}/`.startsWith(prefix),
      ),
    );
    const hiddenByFile = new Map<string, ReadonlySet<string>>();
    const visible = templates.map((each, index) => {
      const { template, hidden } = hideInternal(roots[index] as TreeNode, each.template, {
        all: hidesAll[index] === true,
        hiddenStacks: new Set(
          templates.flatMap(({ parent }, child) =>
            parent?.file === each.file && hidesAll[child] === true ? [parent.logicalId] : [],
          ),
        ),
      });
      hiddenByFile.set(each.file, hidden);
      pipelinePolicies.set(
        each.file,
        pipelineByDefaultPolicy(roots[index] as TreeNode, each.template),
      );
      libraries.set(each.file, libraryIam(roots[index] as TreeNode, each.template));
      return { ...each, template };
    });
    const model = extract(layout, tree, visible);
    const { folded, uses } = attach(
      fold(model),
      visible.map(({ file, template, parent }) => ({
        file,
        template,
        paths: resourcePaths(model, file),
        parent,
      })),
    );
    return { stack: { layout, templates: visible }, model, folded, uses, hidden: hiddenByFile };
  });
  const resolve = resolveStacks(stacks);
  const resolved = resolve();
  const groups = resolve((node) => node.cfnType === "AWS::EC2::SecurityGroup");
  const logged = resolveStacks(
    stacks.map((each) => ({
      ...each,
      folded: {
        ...each.folded,
        absorbedBy: new Map([
          ...each.folded.absorbedBy,
          ...each.stack.templates.flatMap(({ file, template }) =>
            creditLogGroupsToSoleWriter(
              template,
              resourcePaths(each.model, file),
              each.folded.absorbedBy,
            ),
          ),
        ]),
      },
    })),
  )();
  const stackOfTemplate = new Map(
    stacks.map(({ stack }) => [stack.layout.templateFile, stack.layout.stackPath]),
  );
  let first = 0;
  const byStack = stacks.map(({ stack }) => logged.slice(first, (first += stack.templates.length)));
  // For one direction, deploy actions win over event sources, event sources over integrations,
  // integrations over IAM, IAM over property references, those over security group rules, and
  // those over the builds a pipeline runs.
  // A Service Catalog product's resources deploy wherever the product is provisioned.
  const places = stacks.flatMap(({ stack: { layout, templates } }) =>
    templates.map(({ product }): Place =>
      product === undefined
        ? { stack: layout.stackPath, account: layout.account, region: layout.region }
        : { stack: product },
    ),
  );
  const lookup = nameLookup(
    resolved.map((each, index) => ({ ...each, ...(places[index] as Place) })),
  );
  const named = places.map(lookup);
  const iam = resolved.map(({ file, template, absorbedBy, hidden }, index) =>
    inferIam(
      template,
      absorbedBy,
      hidden,
      pipelinePolicies.get(file),
      libraries.get(file),
      named[index],
    ),
  );
  const actions = resolved.map(({ template, absorbedBy }) =>
    inferPipelineActions(template, absorbedBy, stackOfTemplate),
  );
  const results: InferResult[] = [
    { edges: actions.flat().filter(({ kind }) => kind === "deploy"), warnings: [] },
    ...resolved.map(({ template, absorbedBy, hidden }) =>
      inferEvents(template, absorbedBy, hidden),
    ),
    // Grants that only feed an event source's poller are evidence of its trigger.
    ...iam.map(({ triggers }) => ({ edges: triggers, warnings: [] })),
    ...resolved.map(({ template, absorbedBy, hidden }) =>
      inferIntegrations(template, absorbedBy, hidden),
    ),
    ...iam,
    ...resolved.map(({ template, absorbedBy, hidden }, index) =>
      inferRefs(template, absorbedBy, hidden, named[index]),
    ),
    ...stacks.map(({ uses }) => ({ edges: uses, warnings: [] })),
    ...byStack.map(inferMetrics),
    ...groups.map(({ template, absorbedBy, hidden }) => inferNetwork(template, absorbedBy, hidden)),
    { edges: actions.flat().filter(({ kind }) => kind !== "deploy"), warnings: [] },
  ];
  const merged = mergeStages(stacks.map(({ stack, folded }) => ({ layout: stack.layout, folded })));
  const edges = results.flatMap((result) =>
    result.edges
      .map((edge) => ({
        ...edge,
        from: merged.logical.get(edge.from) as ConstructPath,
        to: merged.logical.get(edge.to) as ConstructPath,
      }))
      // A relation into the logical module that holds its source is a parent-child relation,
      // which LikeC4 rejects; a Stage's stack and its top-level namesake are one module.
      .filter((edge) => edge.from !== edge.to && !edge.from.startsWith(`${edge.to}/`)),
  );
  const library = iam.flatMap((result) => result.library);
  const keys = results.flatMap((result) => result.unlisted ?? []);
  const distinct = (list: readonly string[]) => [...new Set(list.map(maskAccountIds))].sort();
  const listed = distinct([
    ...warnings,
    ...drawn.flatMap((stack) => stack.warnings),
    ...results.flatMap((result) => result.warnings),
  ]);
  // A text that one stack lists is not summed up from another, so the counts match --verbose.
  const isListed = new Set(listed);
  const unlisted = (list: readonly string[]) =>
    distinct(list).filter((warning) => !isListed.has(warning));
  const pipelines = iam.flatMap((result) => result.cdkPipelines);
  const libraryUnlisted = unlisted(library);
  const keysUnlisted = unlisted(keys);
  return {
    model: emit(merged.stacks, onePerDirection(edges)),
    warnings: distinct([
      ...listed,
      ...cdkPipelinesSummary(pipelines),
      ...unlistedSummary(libraryUnlisted.length, keysUnlisted.length),
    ]),
    unlisted: unlisted([
      ...pipelines.map(([, warning]) => warning),
      ...libraryUnlisted,
      ...keysUnlisted,
    ]),
  };
}
