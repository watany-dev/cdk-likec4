import type { StackInput, StackLayout, StackTemplate, Template, TreeNode } from "./assembly.js";
import { customResourcesNamedByRef } from "./custom-resources.js";
import { byKey, compare } from "./compare.js";
import { InputError } from "./errors.js";
import { constructPath } from "./ir.js";
import { defaultLogicalId } from "./logical-id.js";
import type { ConstructPath, Model, Node } from "./ir.js";

interface Resource {
  readonly file: string;
  readonly logicalId: string;
  readonly type: string;
  readonly namedByRef: boolean;
}

const PATH_METADATA_FIX =
  "Synthesize with path metadata enabled: the CDK CLI enables it unless `--no-path-metadata` or " +
  '`"pathMetadata": false` in cdk.json is set; an App created in code needs the context ' +
  '`"aws:cdk:enable-path-metadata": true`.';

export const NESTED_STACK_FQN = "aws-cdk-lib.NestedStack";
export const STACK_FQN = "aws-cdk-lib.Stack";
export const PRODUCT_STACK_FQN = "aws-cdk-lib.aws_servicecatalog.ProductStack";

const ASSET_METADATA_FIX =
  "Synthesize with asset metadata enabled: the CDK CLI enables it unless `--no-asset-metadata` or " +
  '`"assetMetadata": false` in cdk.json is set; an App created in code needs the context ' +
  '`"aws:cdk:enable-asset-metadata": true`.';

const RESYNTH_TOGETHER =
  "Re-run `cdk synth` so that the templates and tree.json come from the same synthesis.";

const NESTED_STACK_RESOURCE_TYPE = "AWS::CloudFormation::Stack";

/**
 * True for the construct `P/X` of a nested stack. NestedStack puts its AWS::CloudFormation::Stack
 * at `P/X.NestedStack/X.NestedStackResource`, which holds for every subclass, too: tree.json gives
 * a subclass in a jsii library its own fqn, such as aws-eks's KubectlProvider.
 */
function isNestedStack(node: TreeNode, parent: TreeNode): boolean {
  if (node.fqn === NESTED_STACK_FQN) return true;
  const holder = parent.children.find((sibling) => sibling.id === `${node.id}.NestedStack`);
  return (
    holder?.children.some(
      (child) =>
        child.id === `${node.id}.NestedStackResource` &&
        child.cfnType === NESTED_STACK_RESOURCE_TYPE,
    ) === true
  );
}

/**
 * True for a construct that starts another template's resources: a nested stack, a child Stack or
 * a Service Catalog ProductStack.
 */
function startsStack(node: TreeNode, parent: TreeNode): boolean {
  return isNestedStack(node, parent) || [STACK_FQN, PRODUCT_STACK_FQN].includes(node.fqn as string);
}

/** `root` and the nodes below it, without entering a construct that starts another template. */
function scope(root: TreeNode): TreeNode[] {
  return [root, ...root.children.filter((child) => !startsStack(child, root)).flatMap(scope)];
}

function findNode(root: TreeNode, path: ConstructPath): TreeNode | undefined {
  if (root.path === path) return root;
  const child = root.children.find(
    (node) => path === node.path || path.startsWith(`${node.path}/`),
  );
  return child === undefined ? undefined : findNode(child, path);
}

/** The nested stack's construct `P/X` of the AWS::CloudFormation::Stack at `P/X.NestedStack/X.NestedStackResource`. */
function nestedStackOf(tree: TreeNode, resourcePath: ConstructPath): TreeNode | undefined {
  const match = /^(.*)\/([^/]+)\.NestedStack\/\2\.NestedStackResource$/.exec(resourcePath);
  const parent = match === null ? undefined : findNode(tree, constructPath(match[1] as string));
  const node = parent?.children.find((child) => child.id === match?.[2]);
  return node !== undefined && isNestedStack(node, parent as TreeNode) ? node : undefined;
}

/**
 * The construct path of each leaf below `root` that tree.json gives no logical id, by the logical
 * id CDK gives a CfnElement there by default. An id that two leaves share names neither: a
 * construct that is no CfnElement can share an id with a resource that has an overridden one.
 */
function defaultLogicalIds(
  root: TreeNode,
  nodes: readonly TreeNode[],
): (readonly [string, ConstructPath])[] {
  const leaves = nodes
    .filter((node) => node.logicalId === undefined && node.children.length === 0)
    .map(
      (node) =>
        [defaultLogicalId(node.path.slice(root.path.length + 1).split("/")), node.path] as const,
    );
  const count = new Map<string, number>();
  for (const [id] of leaves) count.set(id, (count.get(id) ?? 0) + 1);
  return leaves.filter(([id]) => count.get(id) === 1);
}

export interface ScopedTemplate extends StackTemplate {
  /** The stack's construct for its own template, the NestedStack construct for a nested one. */
  readonly root: TreeNode;
  /** Construct path of every resource, by logical id. */
  readonly paths: ReadonlyMap<string, ConstructPath>;
}

/**
 * Where each template of a stack lives in tree.json. A template's logical ids resolve only within
 * its own part of the tree, because a nested template may reuse its parent's logical ids.
 */
export function scopeTemplates(
  layout: StackLayout,
  tree: TreeNode,
  templates: readonly StackTemplate[],
): readonly ScopedTemplate[] {
  const stack = findNode(tree, layout.stackPath);
  if (stack === undefined)
    throw new InputError(
      `tree.json has no construct at the stack path ${layout.stackPath}.`,
      "Re-run `cdk synth` so that manifest.json and tree.json come from the same synthesis.",
    );
  const scoped = new Map<string, ScopedTemplate>();
  for (const each of templates) {
    const { file, template, parent, product } = each;
    const root =
      product !== undefined
        ? findNode(stack, product)
        : parent === undefined
          ? stack
          : nestedStackOf(
              stack,
              scoped.get(parent.file)?.paths.get(parent.logicalId) as ConstructPath,
            );
    if (root === undefined)
      throw new InputError(
        `${parent?.file} resource ${parent?.logicalId} names the nested template ${file}, ` +
          "but tree.json has no NestedStack construct for it.",
        RESYNTH_TOGETHER,
      );
    const nodes = scope(root);
    const inScope = new Set(nodes.map((node) => node.path));
    const treePaths = new Map([
      ...defaultLogicalIds(root, nodes),
      ...nodes.flatMap((node) =>
        node.logicalId === undefined ? [] : [[node.logicalId, node.path] as const],
      ),
    ]);
    const paths = new Map<string, ConstructPath>();
    for (const declared of template.resources) {
      const path = declared.path ?? treePaths.get(declared.logicalId);
      if (path === undefined)
        throw new InputError(
          `${file} resource ${declared.logicalId} has no aws:cdk:path metadata, ` +
            "and no construct in tree.json has its logical id.",
          PATH_METADATA_FIX,
        );
      if (path === root.path || !inScope.has(path))
        throw new InputError(
          `${file} resource ${declared.logicalId} has aws:cdk:path ${path}, ` +
            `which is not a construct of stack ${root.path} in tree.json.`,
          RESYNTH_TOGETHER,
        );
      paths.set(declared.logicalId, path);
    }
    scoped.set(file, { ...each, root, paths });
  }
  const stackRoots = new Set([...scoped.values()].map(({ root }) => root.path));
  const nestedBelow = (node: TreeNode): TreeNode[] =>
    node.children
      .filter((child) => child.fqn !== STACK_FQN)
      .flatMap((child) => [...(isNestedStack(child, node) ? [child] : []), ...nestedBelow(child)]);
  const unread = nestedBelow(stack).find((node) => !stackRoots.has(node.path));
  if (unread !== undefined)
    throw new InputError(
      `Stack ${layout.stackPath} contains the nested stack ${unread.path}, ` +
        "but no template names its template file in aws:asset:path metadata.",
      ASSET_METADATA_FIX,
    );
  return [...scoped.values()];
}

/**
 * True when every resource of `template` is at the construct path of a construct below the
 * ProductStack `node`, and every L1 construct below it with a logical id in tree.json is declared
 * at its path under that logical id.
 */
function isCurrentTemplate(node: TreeNode, template: Template): boolean {
  const below = new Map(
    scope(node)
      .slice(1)
      .map((each) => [each.path, each.logicalId]),
  );
  const declared = new Map(template.resources.map(({ path, logicalId }) => [path, logicalId]));
  return (
    template.resources.every(({ path }) => below.has(path as ConstructPath)) &&
    [...below].every(
      ([path, logicalId]) => logicalId === undefined || declared.get(path) === logicalId,
    )
  );
}

/**
 * The stack's templates, then the template of each ProductStack below the stack whose current
 * template a product version loads, and a warning for each version that loads no such template.
 * A ProductStack's template is drawn like a nested stack's, without its exports: it is deployed
 * later, by Service Catalog, so nothing in the assembly imports them.
 */
export function withProducts(
  tree: TreeNode,
  { layout, templates, products }: StackInput,
): {
  readonly templates: readonly StackTemplate[];
  readonly warnings: readonly string[];
  /** The ProductStack each loaded template file has the current resources of, by file. */
  readonly deployed: ReadonlyMap<string, ConstructPath>;
} {
  const declared = new Map(
    scopeTemplates(layout, tree, templates).map(({ file, paths }) => [file, paths]),
  );
  const below = (node: TreeNode): TreeNode[] =>
    node.children
      .filter((child) => child.fqn !== STACK_FQN)
      .flatMap((child) => [child, ...below(child)]);
  const productStacks = below(findNode(tree, layout.stackPath) as TreeNode).filter(
    (node) => node.fqn === PRODUCT_STACK_FQN,
  );
  const loaded = [
    ...new Map(
      products.flatMap(({ loads }) => (loads === undefined ? [] : [[loads.file, loads.template]])),
    ),
  ].sort(byKey);
  const owners = new Map<string, TreeNode>();
  for (const [file, template] of loaded) {
    const matching = productStacks.filter((node) => isCurrentTemplate(node, template));
    const taken = new Set(owners.values());
    const owner = matching.find((node) => !taken.has(node)) ?? matching[0];
    if (owner !== undefined) owners.set(file, owner);
  }
  const drawn = new Map<ConstructPath, StackTemplate>();
  for (const [file, template] of loaded) {
    const owner = owners.get(file);
    if (owner !== undefined && !drawn.has(owner.path))
      drawn.set(owner.path, { file, template: { ...template, exports: [] }, product: owner.path });
  }
  const warnings = products.flatMap(({ declaredIn, logicalId, version, loads }) => {
    if (loads !== undefined && owners.has(loads.file)) return [];
    const full = declared.get(declaredIn)?.get(logicalId) as ConstructPath;
    // Without the Stage, like every other path the output shows, so Stages give one warning.
    const path = layout.stagePath === undefined ? full : full.slice(layout.stagePath.length + 1);
    const reason =
      loads === undefined
        ? "it loads no template file of the assembly"
        : "the template file it loads is not the current template of a ProductStack in tree.json";
    return [
      `Service Catalog product ${path.replace(/\/Resource$/, "")} version ` +
        `${typeof version === "string" ? version : `at index ${version}`}: ${reason}; ` +
        "its resources are not in the diagram.",
    ];
  });
  return {
    templates: [...templates, ...drawn.values()],
    warnings,
    deployed: new Map([...owners].map(([file, owner]) => [file, owner.path])),
  };
}

/**
 * One stack's construct tree with the resources of its template and of its nested stacks'
 * templates. A nested stack's own AWS::CloudFormation::Stack resource is left out: its
 * resources stand for it.
 */
export function extract(
  layout: StackLayout,
  tree: TreeNode,
  templates: readonly StackTemplate[],
  /** `scopeTemplates` of the same templates, or of templates these leave resources out of. */
  scoped: readonly ScopedTemplate[] = scopeTemplates(layout, tree, templates),
): Model {
  const stack = (scoped[0] as ScopedTemplate).root;
  const resources = new Map<ConstructPath, Resource>();
  const namedByRef = customResourcesNamedByRef(templates);
  templates.forEach(({ file, template }, index) => {
    const { paths } = scoped[index] as ScopedTemplate;
    const nested = new Set(template.nestedStacks.map(([logicalId]) => logicalId));
    for (const { logicalId, type } of template.resources) {
      if (nested.has(logicalId)) continue;
      const path = paths.get(logicalId) as ConstructPath;
      const clash = resources.get(path);
      if (clash !== undefined)
        throw new InputError(
          `${clash.file} resource ${clash.logicalId} and ${file} resource ${logicalId} ` +
            `share aws:cdk:path ${path}.`,
          "Give each resource its own construct; the generator maps resources by construct path.",
        );
      resources.set(path, {
        file,
        logicalId,
        type,
        namedByRef: namedByRef.get(file)?.has(logicalId) === true,
      });
    }
  });
  const nodes: Node[] = [];
  const visit = (node: TreeNode, parent?: ConstructPath): void => {
    const resource = resources.get(node.path);
    nodes.push({
      id: node.path,
      ...(parent === undefined ? {} : { parent }),
      level: parent === undefined ? "stack" : resource === undefined ? "construct" : "resource",
      ...(node.fqn === undefined ? {} : { fqn: node.fqn }),
      ...(resource === undefined
        ? {}
        : {
            cfnType: resource.type,
            logicalId: resource.logicalId,
            templateFile: resource.file,
            ...(resource.namedByRef ? { namedByRef: true as const } : {}),
          }),
    });
    for (const child of node.children) visit(child, node.path);
  };
  visit(stack);
  return {
    schemaVersion: 1,
    stages: [layout.stagePath ?? "default"],
    nodes: nodes.sort((a, b) => compare(a.id, b.id)),
    edges: [],
  };
}

/** Construct path of each resource node that `file` declares, by logical id. */
export function resourcePaths(model: Model, file: string): Map<string, ConstructPath> {
  return new Map(
    model.nodes.flatMap((node) =>
      node.templateFile === file ? [[node.logicalId as string, node.id] as const] : [],
    ),
  );
}
