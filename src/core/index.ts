import { manifestWarnings, parseTree, readAssembly } from "./assembly.js";
import type { AssemblyFiles, StackInput, StackLayout, TreeNode } from "./assembly.js";
import { attachAcrossStages, sharedAcrossStacks } from "./attach.js";
import { resolveStacks } from "./cross-stack.js";
import { byKey, compare } from "./compare.js";
import { CONFIDENCES, DEFAULT_CONFIG } from "./config.js";
import type { Config } from "./config.js";
import { emit } from "./emit.js";
import { explain } from "./explain.js";
import type { ExplainIndex, ExplainResource, Fate } from "./explain.js";
import { extract, resourcePaths, scopeTemplates, withProducts } from "./extract.js";
import type { ScopedTemplate } from "./extract.js";
import { fold } from "./fold.js";
import type { Element, Folded } from "./fold.js";
import { inferPipelineActions, inferProductTemplates } from "./infer-deploy.js";
import { inferPullThroughCache } from "./infer-cache.js";
import { inferEventPatterns, inferEvents } from "./infer-events.js";
import { inferIam, joinKinds, principalsOfRoles } from "./infer-iam.js";
import { inferIntegrations } from "./infer-integrations.js";
import { inferNetwork } from "./infer-network.js";
import { creditLogGroupsToSoleWriter, inferMetrics } from "./infer-metrics.js";
import { placeInVpcs, toNetwork } from "./infer-placement.js";
import { inferRefs } from "./infer-refs.js";
import { hideInternal, libraryIam, pipelineByDefaultPolicy } from "./internal.js";
import { internals } from "./internals.js";
import type { Internals } from "./internals.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Edge, InferResult } from "./ir.js";
import { InputError } from "./errors.js";
import { maskAccountIds } from "./mask.js";
import { names } from "./naming.js";
import type { Name, Names } from "./naming.js";
import { nameLookup } from "./names.js";
import { isInternalConstruct } from "./registry.js";

export { missingFiles, parseJson } from "./assembly.js";
export type { AssemblyFiles } from "./assembly.js";
export { DEFAULT_CONFIG, parseConfig } from "./config.js";
export type { Config } from "./config.js";
export { firstDifferentLine } from "./diff.js";
export { compare } from "./compare.js";
export { findAssemblies, isAssemblyManifest } from "./discover.js";
export type { Discovery, Entry, FoundAssembly, Tree } from "./discover.js";
export { InputError } from "./errors.js";
export { maskAccountIds } from "./mask.js";
export type { ExplainIndex } from "./explain.js";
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
const rank = (edge: Edge) =>
  edge.via === "pipeline" && edge.kind === "uses" ? 3 : RANK[edge.confidence];

/**
 * Edges in priority order. Of each direction the first edge of the highest confidence wins, a
 * pipeline's build `uses` only when nothing else is left, and later edges of the same kind and
 * `via` add their evidence to it. IAM edges of the same confidence from different Stages join their
 * kinds too, as the actions of one Stage-free policy set would.
 */
function onePerDirection(edges: readonly Edge[]): Edge[] {
  const taken = new Map<string, Edge>();
  const ranked = [...edges].sort((a, b) => rank(a) - rank(b));
  for (const edge of ranked) {
    const key = JSON.stringify([edge.from, edge.to]);
    const kept = taken.get(key);
    if (kept === undefined) taken.set(key, edge);
    else if (
      kept.via === edge.via &&
      (kept.kind === edge.kind || (edge.via === "iam" && kept.confidence === edge.confidence))
    )
      taken.set(key, {
        ...kept,
        kind: kept.kind === edge.kind ? kept.kind : joinKinds(kept.kind, edge.kind),
        evidence: [...new Set([...kept.evidence, ...edge.evidence])].sort(compare),
      });
  }
  return [...taken.values()];
}

const logicalStackPath = ({ stackPath, stagePath }: StackLayout) =>
  constructPath(stagePath === undefined ? stackPath : stackPath.slice(stagePath.length + 1));

/**
 * Stacks with the same path below their Stage are one stack of the logical model: its elements are
 * the union over the Stages. Returns the merged stacks by stack path, and each element's logical
 * construct path by its full one, and the logical module of each element by its logical path.
 */
function mergeStages(
  stacks: readonly {
    layout: StackLayout;
    folded: Folded;
    containers: readonly ConstructPath[];
  }[],
) {
  const merged = new Map<ConstructPath, Map<ConstructPath, Element>>();
  const containers = new Map<ConstructPath, Set<ConstructPath>>();
  // A Stage's stack name holds the Stage name, which the logical model leaves out (INV-21).
  const stackNames = new Map<ConstructPath, string>();
  const firstFullPath = new Map<ConstructPath, string>();
  const logical = new Map<ConstructPath, ConstructPath>();
  const moduleOf = new Map<ConstructPath, ConstructPath>();
  for (const { layout, folded, containers: drawn } of stacks) {
    const { stagePath, stackName } = layout;
    const stackPath = logicalStackPath(layout);
    if (stagePath === undefined && stackName !== undefined) stackNames.set(stackPath, stackName);
    logical.set(folded.stackPath, stackPath);
    const elements = merged.get(stackPath) ?? new Map<ConstructPath, Element>();
    merged.set(stackPath, elements);
    const inStack = containers.get(stackPath) ?? new Set();
    containers.set(stackPath, inStack);
    for (const full of drawn) {
      const relative = constructPath(full.slice(folded.stackPath.length + 1));
      inStack.add(relative);
      logical.set(full, constructPath(`${stackPath}/${relative}`));
    }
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
      moduleOf.set(path, stackPath);
      if (other === undefined) firstFullPath.set(path, full);
      elements.set(element.path, {
        ...element,
        cfnTypes: [...new Set([...(other?.cfnTypes ?? []), ...element.cfnTypes])].sort(compare),
      });
    }
  }
  return {
    stacks: [...merged].sort(byKey).map(([stackPath, elements]) => ({
      stackPath,
      stackName: stackNames.get(stackPath),
      elements: [...elements.values()].sort((a, b) => compare(a.path, b.path)),
      containers: [...(containers.get(stackPath) as Set<ConstructPath>)].sort(compare),
    })),
    logical,
    moduleOf,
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

function unlistedSummary(unspecific: number, keys: number, bootstrap: number): string[] {
  const lines: string[] = [];
  if (unspecific > 0)
    lines.push(
      `IAM warnings on statements that name no specific resource are not listed (${unspecific}); ` +
        'they are Resource "*" for actions that take no resource, on any role, and ARNs with a ' +
        "wildcard in the resource name, on roles that library constructs create or are given. Those " +
        'actions take only Resource "*", and those ARNs come from the constructs and from any such ' +
        "statement your code adds to those roles (addToRolePolicy, addToPolicy, rolePolicyStatements, " +
        "grants). Run with --verbose to list them.",
    );
  if (keys > 0)
    lines.push(
      `References to AWS managed KMS keys (alias/aws/*) are not listed (${keys}); ` +
        "those keys are in no stack. Run with --verbose to list them.",
    );
  if (bootstrap > 0)
    lines.push(
      "References to CDK bootstrap resources (cdk-<qualifier>-assets-*, cdk-<qualifier>-container-assets-*) " +
        `are not listed (${bootstrap}); those resources are in the bootstrap stack, in no stack of the app. ` +
        "Run with --verbose to list them.",
    );
  return lines;
}

export function generate(input: GenerateInput, config: Config = DEFAULT_CONFIG): GenerateResult {
  return build(input, config).result;
}

/** The ids without rename; the renamed ids when a construct has no default id, which only rename gives it. */
function defaultNames(stacks: Parameters<typeof names>[0], naming: Names): Names {
  try {
    return names(stacks, DEFAULT_CONFIG);
  } catch (error) {
    if (error instanceof InputError) return naming;
    throw error;
  }
}

/**
 * The lines that `cdk-likec4 explain` prints for `args`: one element, module or resource query, or
 * the two ends of a relation. Throws `InputError` with near candidates when nothing matches.
 */
export function explainAssembly(
  input: GenerateInput,
  args: readonly string[],
  config: Config = DEFAULT_CONFIG,
): string[] {
  return explain(explainIndexOf(input, config), args);
}

export function explainIndexOf(
  input: GenerateInput,
  config: Config = DEFAULT_CONFIG,
): ExplainIndex {
  return build(input, config).index();
}

/**
 * Hides CDK's internals from each template of `stack`, then extracts and folds what is left. Each
 * template keeps what it was synthesized as, for `internals` and `explain`.
 */
function prepareStack(
  tree: TreeNode,
  { layout, products }: StackInput,
  { templates, deployed, warnings }: ReturnType<typeof withProducts>,
) {
  const scoped = scopeTemplates(layout, tree, templates);
  const internalNestedStacks = scoped.flatMap(({ root }) =>
    root.children
      .filter((child) => isInternalConstruct(child.id, child.fqn))
      .map((child) => `${child.path}/`),
  );
  const hidesAll = ({ root }: ScopedTemplate) =>
    internalNestedStacks.some((prefix) => `${root.path}/`.startsWith(prefix));
  const visible = scoped.map((each) => {
    const { template, reasons } = hideInternal(each, each.template, {
      all: hidesAll(each),
      hiddenStacks: new Set(
        scoped.flatMap((child) =>
          child.parent?.file === each.file && hidesAll(child) ? [child.parent.logicalId] : [],
        ),
      ),
    });
    return {
      ...each,
      template,
      synthesized: each.template,
      /** Construct path of every resource as synthesized, by logical id. */
      declared: each.paths,
      hidden: new Set(reasons.keys()),
      reasons,
      pipelinePolicies: pipelineByDefaultPolicy(each, each.template),
      library: libraryIam(each, each.template),
      // A Service Catalog product's resources deploy wherever the product is provisioned.
      place:
        each.product === undefined
          ? { deployGroup: layout.stackPath, account: layout.account, region: layout.region }
          : { deployGroup: each.product },
    };
  });
  const model = extract(layout, tree, visible, scoped);
  return {
    layout,
    products,
    deployed,
    warnings,
    model,
    prefolded: fold(model),
    templates: visible.map((each) => ({ ...each, paths: resourcePaths(model, each.file) })),
  };
}

type Stack = ReturnType<typeof prepareStack> & {
  readonly folded: Folded;
  readonly uses: readonly Edge[];
  readonly internals: Internals;
};

/**
 * Every inferred relation, in priority order: for one direction, deploy actions win over event
 * sources, event sources over integrations, integrations over IAM, IAM over property references,
 * those over security group rules, and those over the builds a pipeline runs.
 */
function inferRelations(stacks: readonly Stack[]) {
  const { resolve, hidden } = resolveStacks(stacks);
  const elementOf = resolve();
  const groupOf = resolve((node, element) =>
    node.cfnType === "AWS::EC2::SecurityGroup" ? element : undefined,
  );
  // A trail may write a log group of another template through Parameters or Outputs (INV-30).
  const logGroupOf = resolve((node, element) => (element === undefined ? node.id : undefined));
  const soleWriters = creditLogGroupsToSoleWriter(
    stacks.flatMap(({ templates }) =>
      templates.map(({ file, template }) => ({
        template,
        elements: elementOf(file),
        logGroups: logGroupOf(file),
      })),
    ),
  );
  const loggedOf = resolve((node, element) => soleWriters.get(node.id) ?? element);
  // The elements that act with each role, for a policy in another template of its stack that
  // names the role through a nested stack's Parameters or Outputs (INV-22).
  const rolePrincipals = new Map(
    stacks.flatMap(({ templates, folded }) =>
      templates.flatMap(({ template, paths }) => {
        const principalsOf = principalsOfRoles(
          template,
          new Map(
            [...paths].flatMap(([logicalId, path]) => {
              const element = folded.absorbedBy.get(path);
              return element === undefined
                ? []
                : [[logicalId, constructPath(`${folded.stackPath}/${element}`)] as const];
            }),
          ),
        );
        return template.resources
          .filter(({ type }) => type === "AWS::IAM::Role")
          .map(
            ({ logicalId }) =>
              [
                paths.get(logicalId) as ConstructPath,
                { stackPath: folded.stackPath, principals: principalsOf(logicalId) },
              ] as const,
          );
      }),
    ),
  );
  const roleOf = resolve((node) => (rolePrincipals.has(node.id) ? node.id : undefined));
  const resolved = stacks.map((stack) => ({
    ...stack,
    templates: stack.templates.map((each) => ({
      ...each,
      refs: elementOf(each.file),
      hidden: hidden(each.file),
    })),
  }));
  const templates = resolved.flatMap((stack) => stack.templates);
  const logged = resolved.map((stack) =>
    stack.templates.map((each) => ({ ...each, refs: loggedOf(each.file) })),
  );
  const lookup = nameLookup(
    templates.map(({ template, refs, hidden: ids, place }) => ({
      template,
      refs,
      hidden: ids,
      ...place,
    })),
  );
  const iam = resolved.flatMap(({ folded, templates: inStack }) =>
    inStack.map(({ file, template, refs, hidden: ids, pipelinePolicies, library, place }) =>
      inferIam(
        template,
        refs,
        ids,
        pipelinePolicies,
        library,
        lookup(place),
        // Only the stack's own roles act for its policies, not ones it imports from another stack.
        new Map(
          [...roleOf(file)].flatMap(([id, role]) => {
            const { stackPath, principals } = rolePrincipals.get(role) as NonNullable<
              ReturnType<typeof rolePrincipals.get>
            >;
            return stackPath === folded.stackPath ? [[id, principals] as const] : [];
          }),
        ),
      ),
    ),
  );
  const stackOfTemplate = new Map(
    stacks.map(({ layout }) => [layout.templateFile, layout.stackPath]),
  );
  const actions = templates.flatMap(({ template, refs }) =>
    inferPipelineActions(template, refs, stackOfTemplate),
  );
  const productTemplates = resolved.flatMap(({ products, deployed, templates: inStack }) =>
    inferProductTemplates(products, deployed, (file, logicalId) =>
      inStack.find((each) => each.file === file)?.refs.get(logicalId),
    ),
  );
  const results: InferResult[] = [
    {
      edges: [...actions.filter(({ kind }) => kind === "deploy"), ...productTemplates],
      warnings: [],
    },
    ...templates.map(({ template, refs, hidden: ids }) => inferEvents(template, refs, ids)),
    ...logged.map(inferEventPatterns),
    // Grants that only feed an event source's poller are evidence of its trigger.
    ...iam.map(({ triggers }) => ({ edges: triggers, warnings: [] })),
    ...templates.map(({ template, refs, hidden: ids }) => inferIntegrations(template, refs, ids)),
    ...iam,
    ...templates.map(({ template, refs, hidden: ids, place }) =>
      inferRefs(template, refs, ids, lookup(place)),
    ),
    ...stacks.map(({ uses }) => ({ edges: uses, warnings: [] })),
    ...logged.map(inferMetrics),
    ...logged.map(inferPullThroughCache),
    ...templates.map(({ file, template, hidden: ids }) =>
      inferNetwork(template, groupOf(file), ids),
    ),
    { edges: actions.filter(({ kind }) => kind !== "deploy"), warnings: [] },
    { edges: stacks.flatMap((each) => each.internals.edges), warnings: [] },
  ];
  const networkOf = resolve(toNetwork);
  const placed = templates.map(({ file, template, refs }) => ({
    template,
    elements: refs,
    network: networkOf(file),
  }));
  return { results, iam, placed };
}

function build(
  input: GenerateInput,
  config: Config,
): {
  readonly result: GenerateResult;
  readonly index: () => ExplainIndex;
} {
  const assembly = readAssembly(input.files);
  const warnings = assembly.manifests.flatMap(manifestWarnings);
  const tree = parseTree(assembly.tree);
  const drawn = assembly.stacks.map((stack) => ({ stack, ...withProducts(tree, stack) }));
  const shared = sharedAcrossStacks(
    drawn.flatMap(({ stack, templates }) =>
      templates.map((each) => ({ ...each, stage: stack.layout.stagePath ?? "" })),
    ),
  );
  const prepared = drawn.map(({ stack, ...products }) => prepareStack(tree, stack, products));
  const internalsOf = (stack: (typeof prepared)[number], folded: Folded) =>
    internals(
      folded,
      stack.templates.map((each) => ({
        ...each,
        template: each.synthesized,
        paths: each.declared,
      })),
    );
  // An internal element counts as drawn at its path, so an accessory at that path in another Stage
  // stays and meets it in `mergeStages` (INV-50).
  const stacks: Stack[] = attachAcrossStages(
    prepared.map((stack) => ({
      ...stack,
      logicalModule: logicalStackPath(stack.layout),
      folded: stack.prefolded,
    })),
    shared,
    (stack, folded) => internalsOf(stack, folded).elements.map(({ path }) => path),
  ).map(({ attached: { folded, uses }, ...stack }) => ({
    ...stack,
    folded,
    uses,
    internals: internalsOf(stack, folded),
  }));
  const { results, iam, placed } = inferRelations(stacks);
  // Only the model gets CDK's internals; inference above sees none of them.
  const merged = mergeStages(
    stacks.map(({ layout, folded, internals: inside, templates }) => ({
      layout,
      folded: { ...folded, elements: [...folded.elements, ...inside.elements] },
      containers: templates.flatMap(({ product }) => (product === undefined ? [] : [product])),
    })),
  );
  const logicalOf = (path: ConstructPath) => merged.logical.get(path) as ConstructPath;
  const edges = results.flatMap((result) =>
    result.edges
      .map((edge) => ({ ...edge, from: logicalOf(edge.from), to: logicalOf(edge.to) }))
      // A relation into the logical module that holds its source is a parent-child relation,
      // which LikeC4 rejects; a Stage's stack and its top-level namesake are one module, and a
      // Stack inside a Stack is a module of its own, though its path is below the other's.
      .filter(({ from, to }) => from !== to && merged.moduleOf.get(from) !== to),
  );
  // CDK's internals stay out of the deployment model, as out of every view but `internals`.
  const placements = stacks.map(({ layout, folded }) => ({
    stagePath: layout.stagePath,
    cdkPath: folded.stackPath,
    stackPath: logicalOf(folded.stackPath),
    stackName: layout.stackName ?? layout.artifactId,
    account: layout.account,
    region: layout.region,
    elements: folded.elements.map((element) =>
      logicalOf(constructPath(`${folded.stackPath}/${element.path}`)),
    ),
  }));
  const naming = names(merged.stacks, config);
  const lowest = CONFIDENCES.indexOf(config.minConfidence);
  const relations: Edge[] = [];
  const undrawn: Edge[] = [];
  for (const relation of onePerDirection(edges))
    (CONFIDENCES.indexOf(relation.confidence) >= lowest ? relations : undrawn).push(relation);
  const model = emit(merged.stacks, relations, naming, placements, placeInVpcs(placed, logicalOf));
  const unspecific = iam.flatMap((result) => result.unspecificWarnings);
  const keys = results.flatMap((result) => result.unlisted ?? []);
  const bootstrap = iam.flatMap((result) => result.bootstrapWarnings);
  const distinct = (list: readonly string[]) => [...new Set(list.map(maskAccountIds))].sort();
  const listed = distinct([
    ...warnings,
    ...drawn.flatMap((stack) => stack.warnings),
    ...results.flatMap((result) => result.warnings),
    ...model.warnings,
  ]);
  // A text that one stack lists is not summed up from another, so the counts match --verbose.
  const isListed = new Set(listed);
  const unlisted = (list: readonly string[]) =>
    distinct(list).filter((warning) => !isListed.has(warning));
  const pipelines = iam.flatMap((result) => result.cdkPipelines);
  const unspecificUnlisted = unlisted(unspecific);
  const keysUnlisted = unlisted(keys);
  const bootstrapUnlisted = unlisted(bootstrap);
  const result = {
    model: model.text,
    warnings: distinct([
      ...listed,
      ...cdkPipelinesSummary(pipelines),
      ...unlistedSummary(unspecificUnlisted.length, keysUnlisted.length, bootstrapUnlisted.length),
    ]),
    unlisted: unlisted([
      ...pipelines.map(([, warning]) => warning),
      ...unspecificUnlisted,
      ...keysUnlisted,
      ...bootstrapUnlisted,
    ]),
  };
  return {
    result,
    index: () => {
      const { modules, elements, resources } = explainIndex(stacks, merged, naming);
      return {
        modules,
        elements,
        relations,
        undrawn,
        minConfidence: config.minConfidence,
        resources,
      };
    },
  };
}

/** The modules, elements and resources of `explain`, each with its id without rename. */
function explainIndex(
  stacks: readonly Stack[],
  merged: ReturnType<typeof mergeStages>,
  naming: Names,
): Pick<ExplainIndex, "modules" | "elements" | "resources"> {
  const plain = defaultNames(merged.stacks, naming);
  const fullPaths = new Map<ConstructPath, ConstructPath[]>();
  for (const [full, logical] of merged.logical)
    fullPaths.set(logical, [...(fullPaths.get(logical) ?? []), full].sort(compare));
  const logicalOf = (full: string) => merged.logical.get(constructPath(full)) as ConstructPath;
  const resources = stacks.flatMap(
    ({ layout, templates, folded, prefolded, internals: inside }): ExplainResource[] => {
      const { stackPath } = layout;
      const module = logicalOf(stackPath);
      return templates.flatMap(({ file, synthesized, declared, paths, reasons }) => {
        const nested = new Map(synthesized.nestedStacks);
        return synthesized.resources.map((resource): ExplainResource => {
          const hidden = reasons.get(resource.logicalId);
          const full = declared.get(resource.logicalId) as ConstructPath;
          const path = paths.get(resource.logicalId);
          const element = path === undefined ? undefined : folded.absorbedBy.get(path);
          const foldedInto = path === undefined ? undefined : prefolded.absorbedBy.get(path);
          const nestedFile = nested.get(resource.logicalId);
          const internal = inside.members.get(file)?.get(resource.logicalId);
          const fate: Fate =
            internal !== undefined
              ? {
                  drawn: "internal",
                  element: logicalOf(`${stackPath}/${internal}`),
                  ...(hidden === undefined ? {} : { reason: hidden }),
                }
              : hidden !== undefined
                ? { drawn: "hidden", reason: hidden }
                : nestedFile !== undefined
                  ? { drawn: "nested-stack", file: nestedFile }
                  : element === undefined
                    ? { drawn: "auxiliary" }
                    : {
                        drawn: "element",
                        element: logicalOf(`${stackPath}/${element}`),
                        ...(foldedInto === element
                          ? {}
                          : {
                              attachedFrom: {
                                path: constructPath(`${module}/${foldedInto}`),
                                type: prefolded.elements.find((each) => each.path === foldedInto)
                                  ?.primaryType as string,
                              },
                            }),
                      };
          return {
            module,
            file,
            logicalId: resource.logicalId,
            type: resource.type,
            path: full,
            logicalPath: constructPath(`${module}${full.slice(stackPath.length)}`),
            fate,
          };
        });
      });
    },
  );
  return {
    modules: merged.stacks.flatMap(({ stackPath, containers }) => {
      const { id, title, description } = naming.modules.get(stackPath) as Name;
      const plainId = (plain.modules.get(stackPath) as Name).id;
      return [
        {
          id,
          defaultId: plainId,
          title,
          description,
          path: stackPath,
          fullPaths: fullPaths.get(stackPath) as ConstructPath[],
        },
        ...containers.map((container) => {
          const path = constructPath(`${stackPath}/${container}`);
          const name = naming.elements.get(path) as Name;
          return {
            id: `${id}.${name.id}`,
            defaultId: `${plainId}.${(plain.elements.get(path) as Name).id}`,
            title: name.title,
            description: name.description,
            path,
            fullPaths: fullPaths.get(path) ?? [],
            of: stackPath,
          };
        }),
      ];
    }),
    elements: merged.stacks.flatMap(({ stackPath, elements }) =>
      elements.map((element) => {
        const path = constructPath(`${stackPath}/${element.path}`);
        const { id, title, description } = naming.elements.get(path) as Name;
        return {
          id: `${(naming.modules.get(stackPath) as Name).id}.${id}`,
          defaultId: `${(plain.modules.get(stackPath) as Name).id}.${(plain.elements.get(path) as Name).id}`,
          title,
          description,
          path,
          fullPaths: fullPaths.get(path) as ConstructPath[],
          module: stackPath,
          kind: element.kind,
          primaryType: element.primaryType,
          icon: element.icon,
          cfnTypes: element.cfnTypes,
        };
      }),
    ),
    resources: resources.sort(
      (a, b) =>
        compare(a.module, b.module) ||
        compare(a.path, b.path) ||
        compare(a.file, b.file) ||
        compare(a.logicalId, b.logicalId),
    ),
  };
}
