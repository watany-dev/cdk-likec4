import type { StackLayout, StackTemplate, TreeNode } from "./assembly.js";
import { InputError } from "./errors.js";
import { constructPath } from "./ir.js";
import type { ConstructPath, Model, Node } from "./ir.js";

interface Resource {
  readonly file: string;
  readonly logicalId: string;
  readonly type: string;
}

const PATH_METADATA_FIX =
  "Synthesize with path metadata enabled: the CDK CLI enables it unless `--no-path-metadata` or " +
  '`"pathMetadata": false` in cdk.json is set; an App created in code needs the context ' +
  '`"aws:cdk:enable-path-metadata": true`.';

const NESTED_STACK_FQN = "aws-cdk-lib.NestedStack";

const ASSET_METADATA_FIX =
  "Synthesize with asset metadata enabled: the CDK CLI enables it unless `--no-asset-metadata` or " +
  '`"assetMetadata": false` in cdk.json is set; an App created in code needs the context ' +
  '`"aws:cdk:enable-asset-metadata": true`.';

const RESYNTH_TOGETHER =
  "Re-run `cdk synth` so that the templates and tree.json come from the same synthesis.";

/** `root` and the nodes below it, without entering a nested stack below `root`. */
function scope(root: TreeNode): TreeNode[] {
  const all: TreeNode[] = [];
  const stack = [root];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    all.push(node);
    stack.push(...node.children.filter((child) => child.fqn !== NESTED_STACK_FQN));
  }
  return all;
}

function findNode(root: TreeNode, path: ConstructPath): TreeNode | undefined {
  if (root.path === path) return root;
  const child = root.children.find(
    (node) => path === node.path || path.startsWith(`${node.path}/`),
  );
  return child === undefined ? undefined : findNode(child, path);
}

/** The NestedStack construct `P/X` of the AWS::CloudFormation::Stack at `P/X.NestedStack/X.NestedStackResource`. */
function nestedStackOf(tree: TreeNode, resourcePath: ConstructPath): TreeNode | undefined {
  const match = /^(.*)\/([^/]+)\.NestedStack\/\2\.NestedStackResource$/.exec(resourcePath);
  const node =
    match === null ? undefined : findNode(tree, constructPath(`${match[1]}/${match[2]}`));
  return node?.fqn === NESTED_STACK_FQN ? node : undefined;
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
): Model {
  const stack = findNode(tree, layout.stackPath);
  if (stack === undefined)
    throw new InputError(
      `tree.json has no construct at the stack path ${layout.stackPath}.`,
      "Re-run `cdk synth` so that manifest.json and tree.json come from the same synthesis.",
    );
  const resources = new Map<ConstructPath, Resource>();
  /** Resolved construct path by template file and logical id. */
  const pathOf = new Map<string, Map<string, ConstructPath>>();
  /** Paths of the stack and of every nested stack that has a template. */
  const roots = new Set<ConstructPath>();
  for (const { file, template, parent } of templates) {
    const root =
      parent === undefined
        ? stack
        : nestedStackOf(stack, pathOf.get(parent.file)?.get(parent.logicalId) as ConstructPath);
    if (root === undefined)
      throw new InputError(
        `${parent?.file} resource ${parent?.logicalId} names the nested template ${file}, ` +
          "but tree.json has no NestedStack construct for it.",
        RESYNTH_TOGETHER,
      );
    roots.add(root.path);
    const nodes = scope(root);
    const inScope = new Set(nodes.map((node) => node.path));
    const treePaths = new Map(
      nodes.flatMap((node) =>
        node.logicalId === undefined ? [] : [[node.logicalId, node.path] as const],
      ),
    );
    const paths = new Map<string, ConstructPath>();
    pathOf.set(file, paths);
    const nested = new Set(template.nestedStacks.map(([logicalId]) => logicalId));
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
      if (nested.has(declared.logicalId)) continue;
      const clash = resources.get(path);
      if (clash !== undefined)
        throw new InputError(
          `${clash.file} resource ${clash.logicalId} and ${file} resource ${declared.logicalId} ` +
            `share aws:cdk:path ${path}.`,
          "Give each resource its own construct; the generator maps resources by construct path.",
        );
      resources.set(path, { file, logicalId: declared.logicalId, type: declared.type });
    }
  }
  const below = (node: TreeNode): TreeNode[] =>
    node.children.flatMap((child) => [child, ...below(child)]);
  const unread = below(stack).find(
    (node) => node.fqn === NESTED_STACK_FQN && !roots.has(node.path),
  );
  if (unread !== undefined)
    throw new InputError(
      `Stack ${layout.stackPath} contains the nested stack ${unread.path}, ` +
        "but no template names its template file in aws:asset:path metadata.",
      ASSET_METADATA_FIX,
    );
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
        : { cfnType: resource.type, logicalId: resource.logicalId, templateFile: resource.file }),
    });
    for (const child of node.children) visit(child, node.path);
  };
  visit(stack);
  return {
    schemaVersion: 1,
    stages: [layout.stagePath ?? "default"],
    nodes: nodes.sort((a, b) => (a.id < b.id ? -1 : 1)),
    edges: [],
  };
}
